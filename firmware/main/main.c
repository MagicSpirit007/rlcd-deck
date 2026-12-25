#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_mac.h"
#include "esp_system.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "mbedtls/base64.h"
#include "nvs.h"
#include "nvs_flash.h"

#include "aec_audio.h"
#include "board_peripherals.h"
#include "bot_emotion.h"
#include "local_ui.h"
#include "proto_v1.h"
#include "skill_cache.h"
#include "st7305_panel.h"
#include "usb_link.h"

#define TAG "rlcd_deck"

#define FW_VERSION        "0.7.0-usb"
#define PANEL_SPI_HZ      (24 * 1000 * 1000)
#define HEARTBEAT_MS      500
#define WDOG_POLL_MS      100
#define LINK_TIMEOUT_MS   1500
#define SYNC_MAX_CHUNK    2048u

static char s_device_id[24] = {0};
static SemaphoreHandle_t s_state_lock = NULL;
// Serializes ownership of s_sync_rx and audio/voice lifecycle across usb_rx, watchdog, button, and probe tasks.
// Strict lock order: ALWAYS acquire s_ctrl_op_lock BEFORE s_state_lock.
static SemaphoreHandle_t s_ctrl_op_lock = NULL;

static bool s_link_active = false;
static char s_link_id[48] = {0};
static uint32_t s_mode_id = 0;
static char s_mode_name[24] = "offline";
static bool s_voice_mode = false;
static bool s_voice_muted = false;
static bool s_kws_standby = false;
static float s_kws_vol_db = -6.0f;
static float s_kws_mic_db = 24.0f;
static float s_kws_ref_db = 6.0f;
static int s_kws_nlp_level = 1;
static int64_t s_last_rx_hb_ms = 0;
static uint32_t s_input_event_id = 0;
static uint32_t s_link_drops = 0;
static bool s_self_test_ok = false;
static volatile bool s_probe_running = false;
static volatile bool s_ctrl_busy = false;
static volatile bool s_notice_active = false;
static int64_t s_notice_expire_ms = 0;
static float s_shtc3_offset_c = 0.0f;

static void load_sensor_config_from_nvs(void) {
    nvs_handle_t h = 0;
    if (nvs_open("rlcd_cfg", NVS_READONLY, &h) == ESP_OK) {
        int32_t milli_c = 0;
        if (nvs_get_i32(h, "shtc3_off", &milli_c) == ESP_OK) {
            float off = (float)milli_c / 1000.0f;
            if (off < -15.0f) off = -15.0f;
            if (off > 15.0f) off = 15.0f;
            s_shtc3_offset_c = off;
            board_shtc3_set_temp_offset(s_shtc3_offset_c);
        }
        nvs_close(h);
    }
}

static void save_sensor_config_to_nvs(float offset_c) {
    if (offset_c < -15.0f) offset_c = -15.0f;
    if (offset_c > 15.0f) offset_c = 15.0f;
    s_shtc3_offset_c = offset_c;
    board_shtc3_set_temp_offset(s_shtc3_offset_c);
    nvs_handle_t h = 0;
    if (nvs_open("rlcd_cfg", NVS_READWRITE, &h) == ESP_OK) {
        nvs_set_i32(h, "shtc3_off", (int32_t)(offset_c * 1000.0f));
        nvs_commit(h);
        nvs_close(h);
    }
}

// In-progress skills_sync reassembly state (allocated in PSRAM only during active transfer)
typedef struct {
    bool active;
    uint32_t version;
    uint32_t expected_crc32;
    size_t total_bytes;
    uint8_t *buf;
    uint8_t *bitmap;
    size_t bitmap_bytes;
} skills_sync_rx_t;

static skills_sync_rx_t s_sync_rx = {0};

static void sync_rx_abort(void) {
    free(s_sync_rx.buf);
    free(s_sync_rx.bitmap);
    memset(&s_sync_rx, 0, sizeof(s_sync_rx));
}

static void sync_rx_mark_range(size_t offset, size_t len) {
    for (size_t i = offset; i < offset + len; ++i) {
        s_sync_rx.bitmap[i >> 3] |= (uint8_t)(1u << (i & 7u));
    }
}

static size_t sync_rx_count_received(void) {
    if (!s_sync_rx.active || !s_sync_rx.bitmap) return 0;
    size_t cnt = 0;
    for (size_t i = 0; i < s_sync_rx.total_bytes; ++i) {
        if (s_sync_rx.bitmap[i >> 3] & (uint8_t)(1u << (i & 7u))) {
            cnt++;
        }
    }
    return cnt;
}

static bool run_boot_protocol_selftest(void) {
    const uint8_t check[] = "123456789";
    if (proto_crc16_ccitt_false(check, 9) != 0x29B1u) return false;
    if (proto_crc32_iso_hdlc(check, 9) != 0xCBF43926u) return false;

    uint8_t wire[32] = {0};
    const uint8_t ok_bytes[2] = {'O', 'K'};
    const size_t n = proto_encode_frame(wire, sizeof(wire), PROTO_CH_LOG_TEXT, 0, 1, ok_bytes, 2);
    const uint8_t expected[13] = {
        0xAA, 0x55, 0x01, 0x06, 0x00, 0x01, 0x00, 0x02, 0x00, 0x4F, 0x4B, 0x0F, 0x3F
    };
    if (n != sizeof(expected) || memcmp(wire, expected, sizeof(expected)) != 0) return false;

    uint8_t fb[128];
    memset(fb, 0xFF, sizeof(fb));
    st7305_set_pixel_landscape(fb, 0, 0, false);
    if (fb[74] != (uint8_t)(0xFFu & ~(1u << 1))) return false;

    const uint8_t packed_good[] = {0x80, 0xF7, 0xAA, 0x80};
    uint8_t out10[10] = {0};
    if (!proto_packbits_decode(packed_good, sizeof(packed_good), out10, 10)) return false;
    for (int i = 0; i < 10; ++i) {
        if (out10[i] != 0xAA) return false;
    }
    const uint8_t packed_overflow[] = {0x81, 0xFF};
    if (proto_packbits_decode(packed_overflow, sizeof(packed_overflow), out10, 10)) return false;

    return true;
}

static void init_device_id(void) {
    uint8_t mac[6] = {0};
    ESP_ERROR_CHECK(esp_read_mac(mac, ESP_MAC_WIFI_STA));
    snprintf(s_device_id, sizeof(s_device_id),
             "rlcd-%02x%02x%02x%02x%02x%02x",
             mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
}

static void send_json_obj(uint8_t channel, cJSON *obj, usb_tx_prio_t prio) {
    char *str = cJSON_PrintUnformatted(obj);
    if (str) {
        usb_link_send_json(channel, str, prio);
        cJSON_free(str);
    }
}

static void sample_ui_env(bool usb_connected, local_ui_env_t *out) {
    (void)usb_connected;
    memset(out, 0, sizeof(*out));
    shtc3_reading_t env = {0};
    rtc_datetime_t rtc = {0};
    if (board_shtc3_read(&env)) {
        out->shtc3_valid = true;
        out->temp_c = env.temperature_c;
        out->humidity_pct = env.humidity_pct;
    }
    if (board_rtc_read(&rtc)) {
        out->rtc_valid = true;
        snprintf(out->rtc_hhmm, sizeof(out->rtc_hhmm), "%02u:%02u", rtc.hour, rtc.minute);
    }
}

static void execute_factory_reset_storage(void) {
    sync_rx_abort();
    aec_audio_voice_stop();
    local_ui_exit_voice();
    board_buttons_set_voice_mode(false);
    local_ui_erase_nvs_state();
    nvs_handle_t h = 0;
    if (nvs_open("rlcd_wifi", NVS_READWRITE, &h) == ESP_OK) {
        nvs_erase_all(h);
        nvs_commit(h);
        nvs_close(h);
    }
    if (nvs_open("rlcd_cfg", NVS_READWRITE, &h) == ESP_OK) {
        nvs_erase_all(h);
        nvs_commit(h);
        nvs_close(h);
    }
    s_shtc3_offset_c = 0.0f;
    board_shtc3_set_temp_offset(0.0f);
    skill_cache_erase_all();
    local_ui_reload_skills();
}

static void add_memory_stats(cJSON *obj) {
    cJSON_AddNumberToObject(obj, "heap_internal_free",
                            (double)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    cJSON_AddNumberToObject(obj, "heap_internal_largest",
                            (double)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    cJSON_AddNumberToObject(obj, "heap_internal_min",
                            (double)heap_caps_get_minimum_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT));
    cJSON_AddNumberToObject(obj, "heap_psram_free",
                            (double)heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    cJSON_AddNumberToObject(obj, "heap_psram_largest",
                            (double)heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
}

// ---------- M3a Voice Audio Callbacks (Board -> PC) ----------

static void on_voice_audio_up(uint8_t flags, uint32_t stream_id, uint32_t sample_offset,
                              const uint8_t *data, uint16_t len, void *ctx) {
    (void)ctx;
    if (!data || len == 0 || (uint32_t)len + 8u > PROTO_V1_MAX_AUDIO_LEN) return;
    bool active = false;
    xSemaphoreTake(s_state_lock, portMAX_DELAY);
    active = s_link_active && !s_probe_running;
    xSemaphoreGive(s_state_lock);
    if (!active) return;

    uint8_t pkt[PROTO_V1_MAX_AUDIO_LEN];
    pkt[0] = (uint8_t)(stream_id & 0xFFu);
    pkt[1] = (uint8_t)((stream_id >> 8) & 0xFFu);
    pkt[2] = (uint8_t)((stream_id >> 16) & 0xFFu);
    pkt[3] = (uint8_t)((stream_id >> 24) & 0xFFu);
    pkt[4] = (uint8_t)(sample_offset & 0xFFu);
    pkt[5] = (uint8_t)((sample_offset >> 8) & 0xFFu);
    pkt[6] = (uint8_t)((sample_offset >> 16) & 0xFFu);
    pkt[7] = (uint8_t)((sample_offset >> 24) & 0xFFu);
    memcpy(pkt + 8, data, len);
    usb_link_send_frame(PROTO_CH_AUDIO_UP, flags, pkt, (uint16_t)(len + 8u), USB_TX_PRIO_NORMAL);
}

static void on_voice_playback_progress(uint32_t stream_id, uint32_t played_samples,
                                       uint32_t underruns, void *ctx) {
    (void)ctx;
    char lid[48] = {0};
    bool active = false;
    xSemaphoreTake(s_state_lock, portMAX_DELAY);
    active = s_link_active;
    strlcpy(lid, s_link_id, sizeof(lid));
    xSemaphoreGive(s_state_lock);
    if (!active) return;

    cJSON *msg = cJSON_CreateObject();
    cJSON_AddStringToObject(msg, "type", "playback_progress");
    cJSON_AddStringToObject(msg, "link_id", lid);
    cJSON_AddNumberToObject(msg, "stream_id", (double)stream_id);
    cJSON_AddNumberToObject(msg, "played_samples", (double)played_samples);
    cJSON_AddNumberToObject(msg, "underruns", (double)underruns);
    send_json_obj(PROTO_CH_CTRL_JSON, msg, USB_TX_PRIO_NORMAL);
    cJSON_Delete(msg);
}

static void on_voice_playback_done(uint32_t stream_id, uint32_t played_samples,
                                   uint32_t underruns, void *ctx) {
    (void)ctx;
    char lid[48] = {0};
    bool active = false;
    xSemaphoreTake(s_state_lock, portMAX_DELAY);
    active = s_link_active;
    strlcpy(lid, s_link_id, sizeof(lid));
    xSemaphoreGive(s_state_lock);
    if (!active) return;

    cJSON *msg = cJSON_CreateObject();
    cJSON_AddStringToObject(msg, "type", "playback_done");
    cJSON_AddStringToObject(msg, "link_id", lid);
    cJSON_AddNumberToObject(msg, "stream_id", (double)stream_id);
    cJSON_AddNumberToObject(msg, "played_samples", (double)played_samples);
    cJSON_AddNumberToObject(msg, "underruns", (double)underruns);
    send_json_obj(PROTO_CH_CTRL_JSON, msg, USB_TX_PRIO_HIGH);
    cJSON_Delete(msg);
}

static void on_voice_playback_stopped(uint32_t stream_id, uint32_t played_samples,
                                      const char *reason, void *ctx) {
    (void)ctx;
    char lid[48] = {0};
    bool active = false;
    xSemaphoreTake(s_state_lock, portMAX_DELAY);
    active = s_link_active;
    strlcpy(lid, s_link_id, sizeof(lid));
    xSemaphoreGive(s_state_lock);
    if (!active) return;

    cJSON *msg = cJSON_CreateObject();
    cJSON_AddStringToObject(msg, "type", "playback_stopped");
    cJSON_AddStringToObject(msg, "link_id", lid);
    cJSON_AddNumberToObject(msg, "stream_id", (double)stream_id);
    cJSON_AddNumberToObject(msg, "played_samples", (double)played_samples);
    cJSON_AddStringToObject(msg, "reason", reason ? reason : "stopped");
    send_json_obj(PROTO_CH_CTRL_JSON, msg, USB_TX_PRIO_HIGH);
    cJSON_Delete(msg);
}

static void on_voice_mic_level(uint8_t level_pct, void *ctx) {
    (void)ctx;
    local_ui_set_voice_mic_level(level_pct);
}

static void on_voice_spk_level(uint8_t level_pct, void *ctx) {
    (void)ctx;
    local_ui_set_voice_spk_level(level_pct);
}

static void stop_voice_local_cleanly(void) {
    s_kws_standby = false;
    aec_audio_voice_stop();
    local_ui_exit_voice();
    board_buttons_set_voice_mode(false);
    xSemaphoreTake(s_state_lock, portMAX_DELAY);
    s_voice_mode = false;
    xSemaphoreGive(s_state_lock);
}

static void on_frame_done(uint16_t seq, uint32_t mode_id, uint32_t spi_us,
                          const st7305_stats_t *stats, void *ctx) {
    (void)ctx;
    char link_id_copy[48] = {0};
    bool active = false;
    bool voice_mode = false;
    xSemaphoreTake(s_state_lock, portMAX_DELAY);
    active = s_link_active;
    voice_mode = s_voice_mode;
    strlcpy(link_id_copy, s_link_id, sizeof(link_id_copy));
    xSemaphoreGive(s_state_lock);

    // Local 30 FPS voice animations do not need per-frame USB/Wi-Fi frame_done ACKs;
    // skipping them keeps the link completely clear for Opus audio & voice_ui control!
    if (!active || s_probe_running || voice_mode) return;

    cJSON *msg = cJSON_CreateObject();
    cJSON_AddStringToObject(msg, "type", "frame_done");
    cJSON_AddStringToObject(msg, "link_id", link_id_copy);
    cJSON_AddNumberToObject(msg, "seq", seq);
    cJSON_AddNumberToObject(msg, "mode_id", mode_id);
    cJSON_AddNumberToObject(msg, "spi_us", spi_us);
    cJSON_AddNumberToObject(msg, "completed", stats->frames_completed);
    cJSON_AddNumberToObject(msg, "distinct", stats->distinct_frames_completed);
    cJSON_AddNumberToObject(msg, "overwritten", stats->frames_overwritten);
    cJSON_AddNumberToObject(msg, "decode_errors", stats->decode_errors);
    send_json_obj(PROTO_CH_CTRL_JSON, msg, USB_TX_PRIO_LOW);
    cJSON_Delete(msg);
}

static void factory_reset_task(void *arg) {
    (void)arg;
    local_ui_show_notice("恢复出厂", "正在清除用户设置与本地清单...", "完成后将自动重启（不清空 PC 原稿与 SD 卡）");
    xSemaphoreTake(s_ctrl_op_lock, portMAX_DELAY);
    execute_factory_reset_storage();
    xSemaphoreGive(s_ctrl_op_lock);
    vTaskDelay(pdMS_TO_TICKS(400));
    esp_restart();
}

static void on_button_event(btn_event_t evt, int64_t ts_ms, void *ctx) {
    (void)ctx;

    // Chord events are always arbitrated locally on-board (Section 4.3); end voice first if active!
    if (evt == BTN_EVT_CHORD_PROV_HINT || evt == BTN_EVT_CHORD_RESET_HINT ||
        evt == BTN_EVT_CHORD_PROVISION || evt == BTN_EVT_CHORD_FACTORY_RESET_EXEC) {
        bool was_voice = false;
        char lid_copy[48] = {0};
        uint32_t mid_copy = 0;
        uint32_t evt_id = 0;
        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        was_voice = s_voice_mode;
        strlcpy(lid_copy, s_link_id, sizeof(lid_copy));
        mid_copy = s_mode_id;
        evt_id = ++s_input_event_id;
        xSemaphoreGive(s_state_lock);

        if (was_voice) {
            aec_audio_voice_request_fast_stop();
            xSemaphoreTake(s_ctrl_op_lock, portMAX_DELAY);
            stop_voice_local_cleanly();
            xSemaphoreGive(s_ctrl_op_lock);
            if (lid_copy[0]) {
                cJSON *msg = cJSON_CreateObject();
                cJSON_AddStringToObject(msg, "link_id", lid_copy);
                cJSON_AddNumberToObject(msg, "mode_id", mid_copy);
                cJSON_AddNumberToObject(msg, "event_id", evt_id);
                cJSON_AddStringToObject(msg, "gesture", btn_event_name(evt));
                cJSON_AddNumberToObject(msg, "ts_ms", (double)ts_ms);
                send_json_obj(PROTO_CH_INPUT_EVENT, msg, USB_TX_PRIO_HIGH);
                cJSON_Delete(msg);
            }
        }

        if (evt == BTN_EVT_CHORD_PROV_HINT) {
            s_notice_active = true;
            s_notice_expire_ms = ts_ms + 8000;
            local_ui_show_notice("左键+右键 (3s)", "继续按住至 10 秒：恢复出厂设置",
                                 "当前为纯 USB 有线版，现在松手不会修改任何数据。");
            return;
        }
        if (evt == BTN_EVT_CHORD_RESET_HINT) {
            s_notice_active = true;
            s_notice_expire_ms = ts_ms + 15000;
            local_ui_show_notice("左键+右键 (10s)", "松开双键后执行恢复出厂",
                                 "将清除板端 NVS 设置与 LittleFS 清单；\nPC 原稿不受影响。");
            return;
        }
        if (evt == BTN_EVT_CHORD_PROVISION) {
            s_notice_active = false;
            local_ui_env_t env;
            sample_ui_env(usb_link_is_connected(), &env);
            local_ui_render_offline_skills(&env);
            return;
        }
        if (evt == BTN_EVT_CHORD_FACTORY_RESET_EXEC) {
            xTaskCreate(factory_reset_task, "factory_rst", 4096, NULL, 6, NULL);
            return;
        }
    }

    char link_id_copy[48] = {0};
    uint32_t mode_id_copy = 0;
    uint32_t evt_id = 0;
    bool active = false;
    bool in_voice = false;

    xSemaphoreTake(s_state_lock, portMAX_DELAY);
    active = s_link_active;
    in_voice = s_voice_mode;
    strlcpy(link_id_copy, s_link_id, sizeof(link_id_copy));
    mode_id_copy = s_mode_id;
    evt_id = ++s_input_event_id;
    xSemaphoreGive(s_state_lock);

    if (!active) {
        // Offline local navigation (Section 4.2 & 4.3): 左键=KEY(切Skill/时钟), 右键=BOOT(翻页/双击切组)
        local_ui_env_t env;
        sample_ui_env(usb_link_is_connected(), &env);
        if (evt == BTN_EVT_BOOT_SHORT) {
            s_notice_active = false;
            local_ui_offline_next_page(&env);
        } else if (evt == BTN_EVT_BOOT_DOUBLE) {
            s_notice_active = false;
            local_ui_offline_next_group(&env);
        } else if (evt == BTN_EVT_BOOT_LONG) {
            s_notice_active = true;
            s_notice_expire_ms = ts_ms + 2500;
            local_ui_show_notice("离线模式", "语音对话需要连接 PC 伴侣",
                                 "请插入 USB 并启动 PC 伴侣后再长按右键唤醒。");
        } else if (evt == BTN_EVT_KEY_SHORT) {
            s_notice_active = false;
            local_ui_offline_toggle_view(&env);
        }
        return;
    }

    // In voice mode: immediately silence local speaker on BOOT/KEY short press before PC round-trip!
    if (in_voice && (evt == BTN_EVT_BOOT_SHORT || evt == BTN_EVT_KEY_SHORT)) {
        aec_audio_voice_stream_stop(0, (evt == BTN_EVT_BOOT_SHORT) ? "boot_short_hangup" : "key_short_hangup");
    }

    // Online: forward gesture to active PC companion with link_id + mode_id + monotonic event_id
    cJSON *msg = cJSON_CreateObject();
    cJSON_AddStringToObject(msg, "link_id", link_id_copy);
    cJSON_AddNumberToObject(msg, "mode_id", mode_id_copy);
    cJSON_AddNumberToObject(msg, "event_id", evt_id);
    cJSON_AddStringToObject(msg, "gesture", btn_event_name(evt));
    cJSON_AddNumberToObject(msg, "ts_ms", (double)ts_ms);
    send_json_obj(PROTO_CH_INPUT_EVENT, msg, in_voice ? USB_TX_PRIO_HIGH : USB_TX_PRIO_NORMAL);
    cJSON_Delete(msg);
}

static void send_stats_reply(const char *request_id) {
    st7305_stats_t dstats = {0};
    usb_link_stats_t ustats = {0};
    shtc3_reading_t env = {0};
    rtc_datetime_t rtc = {0};
    skill_cache_status_t lfs = {0};
    local_ui_offline_state_t ui_st = {0};
    voice_audio_stats_t vstats = {0};

    st7305_panel_get_stats(&dstats);
    usb_link_get_stats(&ustats);
    board_shtc3_read(&env);
    board_rtc_read(&rtc);
    skill_cache_get_status(&lfs);
    local_ui_get_offline_state(&ui_st);
    aec_audio_voice_get_stats(&vstats);

    cJSON *msg = cJSON_CreateObject();
    cJSON_AddStringToObject(msg, "type", "m0_stats");
    if (request_id && request_id[0]) cJSON_AddStringToObject(msg, "request_id", request_id);
    cJSON_AddStringToObject(msg, "device_id", s_device_id);
    cJSON_AddStringToObject(msg, "fw_version", FW_VERSION);
    cJSON_AddStringToObject(msg, "active_transport", s_link_active ? "usb" : "offline");
    cJSON_AddBoolToObject(msg, "self_test_ok", s_self_test_ok);
    cJSON_AddNumberToObject(msg, "reset_reason", (double)esp_reset_reason());
    cJSON_AddNumberToObject(msg, "lvgl_stack_hwm", (double)local_ui_get_stack_hwm());
    cJSON_AddNumberToObject(msg, "uptime_ms", (double)(esp_timer_get_time() / 1000));
    cJSON_AddNumberToObject(msg, "link_drops", s_link_drops);
    add_memory_stats(msg);

    cJSON *disp = cJSON_AddObjectToObject(msg, "display");
    cJSON_AddNumberToObject(disp, "spi_hz", PANEL_SPI_HZ);
    cJSON_AddNumberToObject(disp, "submitted", dstats.frames_submitted);
    cJSON_AddNumberToObject(disp, "completed", dstats.frames_completed);
    cJSON_AddNumberToObject(disp, "distinct", dstats.distinct_frames_completed);
    cJSON_AddNumberToObject(disp, "overwritten", dstats.frames_overwritten);
    cJSON_AddNumberToObject(disp, "decode_errors", dstats.decode_errors);
    cJSON_AddNumberToObject(disp, "last_spi_us", dstats.last_spi_us);
    cJSON_AddNumberToObject(disp, "max_spi_us", dstats.max_spi_us);

    cJSON *usb = cJSON_AddObjectToObject(msg, "usb");
    cJSON_AddNumberToObject(usb, "tx_frames_sent", ustats.tx_frames_sent);
    cJSON_AddNumberToObject(usb, "tx_frames_dropped", ustats.tx_frames_dropped);
    cJSON_AddNumberToObject(usb, "rx_frames_ok", ustats.parser.frames_ok);
    cJSON_AddNumberToObject(usb, "rx_bad_headers", ustats.parser.bad_headers);
    cJSON_AddNumberToObject(usb, "rx_crc_errors", ustats.parser.crc_errors);

    cJSON *voice = cJSON_AddObjectToObject(msg, "voice");
    cJSON_AddBoolToObject(voice, "voice_mode", s_voice_mode);
    cJSON_AddBoolToObject(voice, "running", vstats.running);
    cJSON_AddBoolToObject(voice, "muted", vstats.muted);
    cJSON_AddBoolToObject(voice, "pa_enabled", vstats.pa_enabled);
    cJSON_AddNumberToObject(voice, "active_stream_id", (double)vstats.active_stream_id);
    cJSON_AddNumberToObject(voice, "uplink_packets_sent", (double)vstats.uplink_packets_sent);
    cJSON_AddNumberToObject(voice, "downlink_packets_rx", (double)vstats.downlink_packets_rx);
    cJSON_AddNumberToObject(voice, "downlink_decode_errors", (double)vstats.downlink_decode_errors);
    cJSON_AddNumberToObject(voice, "late_packets_dropped", (double)vstats.late_packets_dropped);
    cJSON_AddNumberToObject(voice, "tx_underruns", (double)vstats.tx_underruns);
    cJSON_AddNumberToObject(voice, "rx_overruns", (double)vstats.rx_overruns);
    cJSON_AddNumberToObject(voice, "played_samples", (double)vstats.playback_played_samples);
    cJSON_AddNumberToObject(voice, "internal_ram_delta", (double)vstats.voice_internal_ram_delta);
    cJSON_AddNumberToObject(voice, "psram_delta", (double)vstats.voice_psram_delta);

    cJSON *cache = cJSON_AddObjectToObject(msg, "littlefs");
    cJSON_AddBoolToObject(cache, "mounted", lfs.mounted);
    cJSON_AddBoolToObject(cache, "corrupted", lfs.corrupted);
    cJSON_AddNumberToObject(cache, "total_bytes", (double)lfs.total_bytes);
    cJSON_AddNumberToObject(cache, "used_bytes", (double)lfs.used_bytes);
    cJSON_AddNumberToObject(cache, "skills_version", lfs.active_version);
    cJSON_AddNumberToObject(cache, "skills_crc32", (double)lfs.active_crc32);
    cJSON_AddNumberToObject(cache, "skills_bytes", (double)lfs.active_bytes);

    cJSON *off = cJSON_AddObjectToObject(msg, "offline_ui");
    cJSON_AddNumberToObject(off, "group_count", ui_st.group_count);
    cJSON_AddNumberToObject(off, "total_items", ui_st.total_items);
    cJSON_AddNumberToObject(off, "current_group", ui_st.current_group);
    cJSON_AddNumberToObject(off, "current_page", ui_st.current_page);
    cJSON_AddNumberToObject(off, "current_group_pages", ui_st.current_group_pages);

    cJSON *periph = cJSON_AddObjectToObject(msg, "peripherals");
    cJSON_AddBoolToObject(periph, "shtc3_valid", env.valid);
    if (env.valid) {
        cJSON_AddNumberToObject(periph, "temp_raw_c", env.raw_temperature_c);
        cJSON_AddNumberToObject(periph, "humidity_pct", env.humidity_pct);
    }
    cJSON_AddBoolToObject(periph, "rtc_valid", rtc.valid);
    if (rtc.valid) {
        char iso[32];
        snprintf(iso, sizeof(iso), "%04u-%02u-%02uT%02u:%02u:%02u",
                 rtc.year, rtc.month, rtc.day, rtc.hour, rtc.minute, rtc.second);
        cJSON_AddStringToObject(periph, "rtc_time", iso);
    }

    send_json_obj(PROTO_CH_CTRL_JSON, msg, USB_TX_PRIO_NORMAL);
    cJSON_Delete(msg);
}

// ---------- M0 / M3a Hardware Re-verification Probe Tasks (Dedicated 32KB Stack) ----------

typedef struct {
    char req_id[48];
    char kind[24];   // "slot", "aec", "budget", "m3b_catalog", "m3b_perf", "m3b_snap"
    char format[8];
    char skin[20];
    char state_name[32];
    char effect_name[24];
    char title[48];
    char line1[128];
    char line2[128];
    float volume_db;
    float mic_gain_db;
    float ref_gain_db;
    uint32_t duration_ms;
    bool tx_muted;
    int nlp_level;
} probe_req_t;

static void probe_worker_task(void *arg) {
    probe_req_t *req = (probe_req_t *)arg;
    xSemaphoreTake(s_ctrl_op_lock, portMAX_DELAY);
    stop_voice_local_cleanly();
    xSemaphoreGive(s_ctrl_op_lock);

    if (strcmp(req->kind, "slot") == 0) {
        aec_slot_probe_result_t r = {0};
        aec_audio_run_slot_probe(req->volume_db, req->mic_gain_db, req->ref_gain_db,
                                 req->duration_ms, &r);
        cJSON *msg = cJSON_CreateObject();
        cJSON_AddStringToObject(msg, "type", "m0_audio_slot_probe_ack");
        if (req->req_id[0]) cJSON_AddStringToObject(msg, "request_id", req->req_id);
        cJSON_AddBoolToObject(msg, "ok", r.ok);
        cJSON_AddNumberToObject(msg, "sample_rate", r.sample_rate);
        cJSON_AddNumberToObject(msg, "detected_ref_slot", r.detected_ref_slot);
        cJSON_AddBoolToObject(msg, "ref_tracks_playback", r.ref_tracks_playback);
        cJSON_AddNumberToObject(msg, "tx_underruns", r.tx_underruns);
        cJSON_AddNumberToObject(msg, "rx_overruns", r.rx_overruns);
        cJSON *slots = cJSON_AddArrayToObject(msg, "slots");
        for (int s = 0; s < 4; ++s) {
            cJSON *so = cJSON_CreateObject();
            cJSON_AddNumberToObject(so, "slot", s);
            cJSON_AddNumberToObject(so, "silence_rms", r.silence_rms[s]);
            cJSON_AddNumberToObject(so, "play_rms", r.play_rms[s]);
            cJSON_AddNumberToObject(so, "play_peak", r.play_peak[s]);
            cJSON_AddNumberToObject(so, "play_clip_count", r.play_clip_count[s]);
            cJSON_AddNumberToObject(so, "max_corr", r.max_corr[s]);
            cJSON_AddNumberToObject(so, "best_lag", r.best_lag[s]);
            cJSON_AddItemToArray(slots, so);
        }
        send_json_obj(PROTO_CH_CTRL_JSON, msg, USB_TX_PRIO_NORMAL);
        cJSON_Delete(msg);
    } else if (strcmp(req->kind, "aec") == 0) {
        aec_bench_result_t r = {0};
        aec_audio_run_afe_bench_ex(req->format, req->volume_db, req->mic_gain_db,
                                   req->ref_gain_db, req->duration_ms, req->tx_muted,
                                   req->nlp_level, &r);
        cJSON *msg = cJSON_CreateObject();
        cJSON_AddStringToObject(msg, "type", "m0_audio_aec_bench_ack");
        if (req->req_id[0]) cJSON_AddStringToObject(msg, "request_id", req->req_id);
        cJSON_AddBoolToObject(msg, "ok", r.ok);
        cJSON_AddStringToObject(msg, "format", r.format);
        cJSON_AddNumberToObject(msg, "nlp_level", r.nlp_level);
        cJSON_AddBoolToObject(msg, "tx_muted", r.tx_muted);
        cJSON_AddNumberToObject(msg, "feed_chunksize", r.feed_chunksize);
        cJSON_AddNumberToObject(msg, "fetch_chunksize", r.fetch_chunksize);
        cJSON_AddNumberToObject(msg, "internal_ram_delta", r.internal_ram_delta);
        cJSON_AddNumberToObject(msg, "psram_delta", r.psram_delta);
        cJSON_AddNumberToObject(msg, "mic1_rms", r.mic1_rms);
        cJSON_AddNumberToObject(msg, "mic2_rms", r.mic2_rms);
        cJSON_AddNumberToObject(msg, "ref_rms", r.ref_rms);
        cJSON_AddNumberToObject(msg, "ref_peak", r.ref_peak);
        cJSON_AddNumberToObject(msg, "afe_out_rms", r.afe_out_rms);
        cJSON_AddNumberToObject(msg, "afe_out_peak", r.afe_out_peak);
        cJSON_AddNumberToObject(msg, "erle_db", r.erle_db);
        cJSON_AddNumberToObject(msg, "afe_chunks", r.afe_chunks);
        cJSON_AddNumberToObject(msg, "avg_afe_us", r.avg_afe_us);
        cJSON_AddNumberToObject(msg, "max_afe_us", r.max_afe_us);
        cJSON_AddNumberToObject(msg, "tx_underruns", r.tx_underruns);
        cJSON_AddNumberToObject(msg, "rx_overruns", r.rx_overruns);
        add_memory_stats(msg);
        send_json_obj(PROTO_CH_CTRL_JSON, msg, USB_TX_PRIO_NORMAL);
        cJSON_Delete(msg);
    } else if (strcmp(req->kind, "budget") == 0) {
        opus_smoke_result_t opus = {0};
        aec_audio_run_opus_smoke(&opus);

        uint32_t bg_tx_u = 0, bg_rx_o = 0, bg_frames = 0;
        local_ui_bench_result_t ui_b = {0};
        aec_audio_bg_start();
        local_ui_bench_thorvg_emotion(req->duration_ms, &ui_b);
        aec_audio_bg_stop(&bg_tx_u, &bg_rx_o, &bg_frames);

        cJSON *msg = cJSON_CreateObject();
        cJSON_AddStringToObject(msg, "type", "m0_budget_bench_ack");
        if (req->req_id[0]) cJSON_AddStringToObject(msg, "request_id", req->req_id);
        cJSON_AddBoolToObject(msg, "ok", opus.ok && ui_b.ok);
        add_memory_stats(msg);

        cJSON *op = cJSON_AddObjectToObject(msg, "opus");
        cJSON_AddBoolToObject(op, "ok", opus.ok);
        cJSON_AddNumberToObject(op, "frames_tested", opus.frames_tested);
        cJSON_AddNumberToObject(op, "avg_encoded_bytes", opus.avg_encoded_bytes);
        cJSON_AddNumberToObject(op, "max_encoded_bytes", opus.max_encoded_bytes);
        cJSON_AddNumberToObject(op, "avg_enc_us", opus.avg_enc_us);
        cJSON_AddNumberToObject(op, "max_enc_us", opus.max_enc_us);
        cJSON_AddNumberToObject(op, "avg_dec_us", opus.avg_dec_us);
        cJSON_AddNumberToObject(op, "max_dec_us", opus.max_dec_us);

        cJSON *tvg = cJSON_AddObjectToObject(msg, "thorvg");
        cJSON_AddBoolToObject(tvg, "ok", ui_b.ok);
        cJSON_AddNumberToObject(tvg, "frames", ui_b.frames_rendered);
        cJSON_AddNumberToObject(tvg, "elapsed_ms", ui_b.elapsed_ms);
        cJSON_AddNumberToObject(tvg, "fps", ui_b.fps);
        cJSON_AddNumberToObject(tvg, "audio_bg_frames", bg_frames);
        cJSON_AddNumberToObject(tvg, "audio_tx_underruns", bg_tx_u);
        cJSON_AddNumberToObject(tvg, "audio_rx_overruns", bg_rx_o);

        send_json_obj(PROTO_CH_CTRL_JSON, msg, USB_TX_PRIO_NORMAL);
        cJSON_Delete(msg);
    } else if (strcmp(req->kind, "m3b_catalog") == 0) {
        const bot_emotion_skin_t sk = bot_emotion_parse_skin(req->skin);
        bot_emotion_catalog_audit_t audit = {0};
        local_ui_bench_m3b_emotion_catalog(sk, &audit);

        cJSON *msg = cJSON_CreateObject();
        cJSON_AddStringToObject(msg, "type", "m3b_emotion_catalog_ack");
        if (req->req_id[0]) cJSON_AddStringToObject(msg, "request_id", req->req_id);
        cJSON_AddBoolToObject(msg, "ok", audit.ok);
        cJSON_AddStringToObject(msg, "skin", sk == BOT_EMOTION_SKIN_KAWAII ? "kawaii" : "bot_emotion");
        cJSON_AddNumberToObject(msg, "states_checked", audit.states_checked);
        cJSON_AddNumberToObject(msg, "states_passed", audit.states_passed);
        cJSON_AddNumberToObject(msg, "states_clipped", audit.states_clipped);
        cJSON_AddNumberToObject(msg, "effects_checked", audit.effects_checked);
        cJSON_AddNumberToObject(msg, "effects_passed", audit.effects_passed);
        cJSON_AddNumberToObject(msg, "effects_clipped", audit.effects_clipped);
        cJSON_AddNumberToObject(msg, "min_state_black_px", audit.min_state_black_px);
        cJSON_AddNumberToObject(msg, "min_effect_delta_px", audit.min_effect_delta_px);
        if (audit.first_failed[0]) cJSON_AddStringToObject(msg, "first_failed", audit.first_failed);
        add_memory_stats(msg);
        s_probe_running = false;
        send_json_obj(PROTO_CH_CTRL_JSON, msg, USB_TX_PRIO_NORMAL);
        cJSON_Delete(msg);
    } else if (strcmp(req->kind, "m3b_perf") == 0) {
        const bot_emotion_skin_t sk = bot_emotion_parse_skin(req->skin);
        uint32_t bg_tx_u = 0, bg_rx_o = 0, bg_frames = 0;
        bot_emotion_perf_result_t perf = {0};
        aec_audio_bg_start();
        local_ui_bench_m3b_emotion_fps(sk, req->duration_ms, &perf);
        aec_audio_bg_stop(&bg_tx_u, &bg_rx_o, &bg_frames);

        cJSON *msg = cJSON_CreateObject();
        cJSON_AddStringToObject(msg, "type", "m3b_emotion_perf_ack");
        if (req->req_id[0]) cJSON_AddStringToObject(msg, "request_id", req->req_id);
        cJSON_AddBoolToObject(msg, "ok", perf.ok);
        cJSON_AddStringToObject(msg, "skin", sk == BOT_EMOTION_SKIN_KAWAII ? "kawaii" : "bot_emotion");
        cJSON_AddNumberToObject(msg, "duration_ms", perf.duration_ms);
        cJSON_AddNumberToObject(msg, "total_frames", perf.total_frames);
        cJSON_AddNumberToObject(msg, "distinct_frames", perf.distinct_frames);
        cJSON_AddNumberToObject(msg, "fps", perf.fps);
        cJSON *wins = cJSON_AddArrayToObject(msg, "window_frames");
        for (uint32_t w = 0; w < perf.window_count; ++w) {
            cJSON_AddItemToArray(wins, cJSON_CreateNumber(perf.window_frames[w]));
        }
        cJSON_AddNumberToObject(msg, "avg_render_us", perf.avg_render_us);
        cJSON_AddNumberToObject(msg, "p95_render_us", perf.p95_render_us);
        cJSON_AddNumberToObject(msg, "max_render_us", perf.max_render_us);
        cJSON_AddNumberToObject(msg, "avg_pack_us", perf.avg_pack_us);
        cJSON_AddNumberToObject(msg, "avg_spi_us", perf.avg_spi_us);
        cJSON_AddNumberToObject(msg, "psram_canvas_bytes", perf.psram_canvas_bytes);
        cJSON_AddNumberToObject(msg, "internal_ram_free_before", perf.internal_ram_free_before);
        cJSON_AddNumberToObject(msg, "internal_ram_free_after", perf.internal_ram_free_after);
        cJSON_AddNumberToObject(msg, "internal_ram_largest_after", perf.internal_ram_largest_after);
        cJSON_AddNumberToObject(msg, "psram_free_before", perf.psram_free_before);
        cJSON_AddNumberToObject(msg, "psram_free_after", perf.psram_free_after);
        cJSON_AddNumberToObject(msg, "audio_bg_frames", bg_frames);
        cJSON_AddNumberToObject(msg, "audio_tx_underruns", bg_tx_u);
        cJSON_AddNumberToObject(msg, "audio_rx_overruns", bg_rx_o);
        s_probe_running = false;
        send_json_obj(PROTO_CH_CTRL_JSON, msg, USB_TX_PRIO_NORMAL);
        cJSON_Delete(msg);
    } else if (strcmp(req->kind, "m3b_snap") == 0) {
        const bot_emotion_skin_t sk = bot_emotion_parse_skin(req->skin);
        uint8_t *fb = heap_caps_malloc(ST7305_FB_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        unsigned char *b64 = heap_caps_malloc(2100, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
        bool ok = false;
        if (fb && b64) {
            ok = (local_ui_render_m3b_snapshot(sk, req->state_name, req->effect_name,
                                               req->duration_ms, req->title, req->line1,
                                               req->line2, fb) == ESP_OK);
        }
        if (ok && fb && b64) {
            for (int c = 0; c < 10; ++c) {
                size_t olen = 0;
                mbedtls_base64_encode(b64, 2100, &olen, fb + (size_t)c * 1500u, 1500u);
                b64[olen] = '\0';
                cJSON *ch = cJSON_CreateObject();
                cJSON_AddStringToObject(ch, "type", "m3b_snap_chunk");
                if (req->req_id[0]) cJSON_AddStringToObject(ch, "snap_id", req->req_id);
                cJSON_AddNumberToObject(ch, "chunk", c);
                cJSON_AddNumberToObject(ch, "total", 10);
                cJSON_AddStringToObject(ch, "b64", (const char *)b64);
                send_json_obj(PROTO_CH_CTRL_JSON, ch, USB_TX_PRIO_NORMAL);
                cJSON_Delete(ch);
                vTaskDelay(pdMS_TO_TICKS(10));
            }
        }
        free(b64);
        free(fb);
        cJSON *ack = cJSON_CreateObject();
        cJSON_AddStringToObject(ack, "type", "m3b_emotion_snapshot_ack");
        if (req->req_id[0]) cJSON_AddStringToObject(ack, "request_id", req->req_id);
        cJSON_AddBoolToObject(ack, "ok", ok);
        s_probe_running = false;
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
    }

    s_probe_running = false;
    free(req);
    vTaskDelete(NULL);
}

// ---------- Section 4.4 skills_sync protocol handlers ----------

static void handle_skills_sync_begin(const cJSON *root, const char *req_id) {
    const cJSON *ver_it = cJSON_GetObjectItemCaseSensitive(root, "version");
    const cJSON *tot_it = cJSON_GetObjectItemCaseSensitive(root, "total_bytes");
    const cJSON *crc_it = cJSON_GetObjectItemCaseSensitive(root, "crc32");

    cJSON *ack = cJSON_CreateObject();
    cJSON_AddStringToObject(ack, "type", "skills_sync.begin_ack");
    if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);

    if (!cJSON_IsNumber(ver_it) || !cJSON_IsNumber(tot_it) || !cJSON_IsNumber(crc_it)) {
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "missing_fields");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    const uint32_t ver = (uint32_t)ver_it->valuedouble;
    const size_t total = (size_t)tot_it->valuedouble;
    const uint32_t crc = (uint32_t)crc_it->valuedouble;

    if (total < 2 || total > SKILL_CACHE_MAX_BYTES) {
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "payload_exceeds_60kib_limit");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    skill_cache_status_t lfs = {0};
    skill_cache_get_status(&lfs);
    if (!lfs.mounted || lfs.corrupted) {
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "storage_not_mounted");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    if (lfs.active_slot != 0 && lfs.active_version == ver &&
        lfs.active_crc32 == crc && lfs.active_bytes == total) {
        sync_rx_abort();
        cJSON_AddBoolToObject(ack, "ok", true);
        cJSON_AddBoolToObject(ack, "already_committed", true);
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    if (lfs.total_bytes > 0 && (lfs.total_bytes - lfs.used_bytes) < (total + 8192u)) {
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "insufficient_flash_space");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    sync_rx_abort();
    const size_t bmp_bytes = (total + 7u) / 8u;
    s_sync_rx.buf = heap_caps_calloc(total, 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s_sync_rx.bitmap = heap_caps_calloc(bmp_bytes, 1, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_sync_rx.buf || !s_sync_rx.bitmap) {
        sync_rx_abort();
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "out_of_memory");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    s_sync_rx.active = true;
    s_sync_rx.version = ver;
    s_sync_rx.expected_crc32 = crc;
    s_sync_rx.total_bytes = total;
    s_sync_rx.bitmap_bytes = bmp_bytes;

    cJSON_AddBoolToObject(ack, "ok", true);
    cJSON_AddBoolToObject(ack, "already_committed", false);
    cJSON_AddNumberToObject(ack, "max_chunk_bytes", SYNC_MAX_CHUNK);
    send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
    cJSON_Delete(ack);
}

static void handle_skills_sync_chunk(const cJSON *root, const char *req_id) {
    const cJSON *ver_it = cJSON_GetObjectItemCaseSensitive(root, "version");
    const cJSON *off_it = cJSON_GetObjectItemCaseSensitive(root, "offset");
    const cJSON *b64_it = cJSON_GetObjectItemCaseSensitive(root, "data_b64");

    cJSON *ack = cJSON_CreateObject();
    cJSON_AddStringToObject(ack, "type", "skills_sync.chunk_ack");
    if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);

    if (!s_sync_rx.active || !cJSON_IsNumber(ver_it) || !cJSON_IsNumber(off_it) || !cJSON_IsString(b64_it)) {
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "invalid_sync_state_or_args");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    const uint32_t ver = (uint32_t)ver_it->valuedouble;
    const size_t offset = (size_t)off_it->valuedouble;
    if (ver != s_sync_rx.version || offset >= s_sync_rx.total_bytes) {
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "version_or_offset_mismatch");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    uint8_t decoded[SYNC_MAX_CHUNK + 16];
    size_t olen = 0;
    const char *b64 = b64_it->valuestring;
    if (mbedtls_base64_decode(decoded, sizeof(decoded), &olen,
                              (const unsigned char *)b64, strlen(b64)) != 0 ||
        olen == 0 || olen > SYNC_MAX_CHUNK || offset + olen > s_sync_rx.total_bytes) {
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "base64_or_bounds_error");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    memcpy(s_sync_rx.buf + offset, decoded, olen);
    sync_rx_mark_range(offset, olen);

    cJSON_AddBoolToObject(ack, "ok", true);
    cJSON_AddNumberToObject(ack, "offset", (double)offset);
    cJSON_AddNumberToObject(ack, "received_bytes", (double)sync_rx_count_received());
    send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
    cJSON_Delete(ack);
}

static void handle_skills_sync_commit(const cJSON *root, const char *req_id) {
    const cJSON *ver_it = cJSON_GetObjectItemCaseSensitive(root, "version");
    const cJSON *tot_it = cJSON_GetObjectItemCaseSensitive(root, "total_bytes");
    const cJSON *crc_it = cJSON_GetObjectItemCaseSensitive(root, "crc32");

    cJSON *ack = cJSON_CreateObject();
    cJSON_AddStringToObject(ack, "type", "skills_sync.commit_ack");
    if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);

    if (!s_sync_rx.active || !cJSON_IsNumber(ver_it) || !cJSON_IsNumber(tot_it) || !cJSON_IsNumber(crc_it)) {
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "no_active_sync");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    const uint32_t ver = (uint32_t)ver_it->valuedouble;
    const size_t total = (size_t)tot_it->valuedouble;
    const uint32_t crc = (uint32_t)crc_it->valuedouble;

    if (ver != s_sync_rx.version || total != s_sync_rx.total_bytes || crc != s_sync_rx.expected_crc32) {
        sync_rx_abort();
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "commit_metadata_mismatch");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    const size_t got = sync_rx_count_received();
    if (got != total) {
        sync_rx_abort();
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", "incomplete_chunks");
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    esp_err_t err = skill_cache_commit(ver, s_sync_rx.buf, total, crc);
    sync_rx_abort();

    if (err != ESP_OK) {
        cJSON_AddBoolToObject(ack, "ok", false);
        cJSON_AddStringToObject(ack, "error", esp_err_to_name(err));
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
        return;
    }

    local_ui_reload_skills();
    local_ui_offline_state_t ui_st = {0};
    local_ui_get_offline_state(&ui_st);

    cJSON_AddBoolToObject(ack, "ok", true);
    cJSON_AddNumberToObject(ack, "version", ver);
    cJSON_AddNumberToObject(ack, "crc32", (double)crc);
    cJSON_AddNumberToObject(ack, "total_bytes", (double)total);
    cJSON_AddNumberToObject(ack, "group_count", ui_st.group_count);
    cJSON_AddNumberToObject(ack, "total_items", ui_st.total_items);
    send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
    cJSON_Delete(ack);
}

static void parse_voice_ui_fields(const cJSON *root, local_ui_voice_state_t *vs) {
    memset(vs, 0, sizeof(*vs));
    const cJSON *st = cJSON_GetObjectItemCaseSensitive(root, "state");
    const cJSON *ex = cJSON_GetObjectItemCaseSensitive(root, "expression");
    const cJSON *ef = cJSON_GetObjectItemCaseSensitive(root, "effect");
    const cJSON *es = cJSON_GetObjectItemCaseSensitive(root, "effect_seq");
    const cJSON *sk = cJSON_GetObjectItemCaseSensitive(root, "skin");
    const cJSON *ti = cJSON_GetObjectItemCaseSensitive(root, "title");
    const cJSON *l1 = cJSON_GetObjectItemCaseSensitive(root, "line1");
    const cJSON *l2 = cJSON_GetObjectItemCaseSensitive(root, "line2");
    const cJSON *mu = cJSON_GetObjectItemCaseSensitive(root, "muted");
    const cJSON *ml = cJSON_GetObjectItemCaseSensitive(root, "mic_level");

    strlcpy(vs->state, cJSON_IsString(st) ? st->valuestring : "listening", sizeof(vs->state));
    strlcpy(vs->expression, cJSON_IsString(ex) ? ex->valuestring : "neutral", sizeof(vs->expression));
    if (cJSON_IsString(ef)) strlcpy(vs->effect, ef->valuestring, sizeof(vs->effect));
    if (cJSON_IsNumber(es)) vs->effect_seq = (uint32_t)es->valuedouble;
    strlcpy(vs->skin, cJSON_IsString(sk) ? sk->valuestring : "bot_emotion", sizeof(vs->skin));
    strlcpy(vs->title, cJSON_IsString(ti) ? ti->valuestring : "语音对话", sizeof(vs->title));
    if (cJSON_IsString(l1)) strlcpy(vs->line1, l1->valuestring, sizeof(vs->line1));
    if (cJSON_IsString(l2)) strlcpy(vs->line2, l2->valuestring, sizeof(vs->line2));
    vs->muted = cJSON_IsBool(mu) ? cJSON_IsTrue(mu) : s_voice_muted;
    vs->mic_level = cJSON_IsNumber(ml) ? (uint8_t)ml->valuedouble : 0;
}

static void handle_ctrl_json(const uint8_t *payload, uint16_t len) {
    char *copy = malloc((size_t)len + 1u);
    if (!copy) return;
    memcpy(copy, payload, len);
    copy[len] = '\0';

    cJSON *root = cJSON_Parse(copy);
    free(copy);
    if (!root || !cJSON_IsObject(root)) {
        if (root) cJSON_Delete(root);
        return;
    }

    const cJSON *type_item = cJSON_GetObjectItemCaseSensitive(root, "type");
    const cJSON *req_item = cJSON_GetObjectItemCaseSensitive(root, "request_id");
    const char *type = cJSON_IsString(type_item) ? type_item->valuestring : "";
    const char *req_id = cJSON_IsString(req_item) ? req_item->valuestring : "";
    const int64_t now_ms = esp_timer_get_time() / 1000;

    if (strcmp(type, "hello") == 0) {
        const cJSON *lid_item = cJSON_GetObjectItemCaseSensitive(root, "link_id");
        const char *new_lid = cJSON_IsString(lid_item) ? lid_item->valuestring : "default";

        sync_rx_abort();
        stop_voice_local_cleanly();
        usb_link_reset_session();
        st7305_panel_flush_and_wait_idle();

        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        s_link_active = true;
        strlcpy(s_link_id, new_lid, sizeof(s_link_id));
        s_last_rx_hb_ms = now_ms;
        s_mode_id = 0;
        s_voice_mode = false;
        s_input_event_id = 0;
        strlcpy(s_mode_name, "work", sizeof(s_mode_name));
        s_notice_active = false;
        xSemaphoreGive(s_state_lock);

        skill_cache_status_t lfs = {0};
        skill_cache_get_status(&lfs);

        cJSON *ack = cJSON_CreateObject();
        cJSON_AddStringToObject(ack, "type", "hello_ack");
        if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);
        cJSON_AddStringToObject(ack, "device_id", s_device_id);
        cJSON_AddStringToObject(ack, "model", "ESP32-S3-RLCD-4.2");
        cJSON_AddStringToObject(ack, "fw_version", FW_VERSION);
        cJSON_AddNumberToObject(ack, "proto_ver", PROTO_V1_VERSION);
        cJSON_AddStringToObject(ack, "link_id", new_lid);
        cJSON_AddStringToObject(ack, "transport", "usb");
        cJSON_AddNumberToObject(ack, "skills_version", lfs.active_version);
        cJSON_AddNumberToObject(ack, "skills_crc32", (double)lfs.active_crc32);
        cJSON_AddBoolToObject(ack, "self_test_ok", s_self_test_ok);
        cJSON *caps = cJSON_AddArrayToObject(ack, "capabilities");
        cJSON_AddItemToArray(caps, cJSON_CreateString("display_raw"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("display_packbits"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("input_fsm"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("skills_sync"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("littlefs"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("lvgl_9_5"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("audio_opus"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("audio_pcm"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("aec_mmr"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("voice_overlay"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("bot_emotion_39"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("kawaii_skin"));
        cJSON_AddItemToArray(caps, cJSON_CreateString("kws_standby"));
        add_memory_stats(ack);
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
        cJSON_Delete(ack);
        cJSON_Delete(root);
        return;
    }

    bool link_ok = false;
    xSemaphoreTake(s_state_lock, portMAX_DELAY);
    link_ok = s_link_active;
    xSemaphoreGive(s_state_lock);
    if (!link_ok) {
        cJSON_Delete(root);
        return;
    }

    if (strcmp(type, "heartbeat") == 0) {
        const cJSON *lid_item = cJSON_GetObjectItemCaseSensitive(root, "link_id");
        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        if (s_link_active && cJSON_IsString(lid_item) && strcmp(lid_item->valuestring, s_link_id) == 0) {
            s_last_rx_hb_ms = now_ms;
        }
        xSemaphoreGive(s_state_lock);
    } else if (strcmp(type, "time_sync") == 0) {
        rtc_datetime_t dt = {0};
        dt.year   = (uint16_t)cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(root, "year"));
        dt.month  = (uint8_t)cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(root, "month"));
        dt.day    = (uint8_t)cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(root, "day"));
        dt.hour   = (uint8_t)cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(root, "hour"));
        dt.minute = (uint8_t)cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(root, "minute"));
        dt.second = (uint8_t)cJSON_GetNumberValue(cJSON_GetObjectItemCaseSensitive(root, "second"));
        bool ok = board_rtc_set(&dt);
        rtc_datetime_t rb = {0};
        bool rb_ok = ok && board_rtc_read(&rb);
        cJSON *ack = cJSON_CreateObject();
        cJSON_AddStringToObject(ack, "type", "time_sync_ack");
        if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);
        cJSON_AddBoolToObject(ack, "ok", rb_ok);
        if (rb_ok) {
            char iso[32];
            snprintf(iso, sizeof(iso), "%04u-%02u-%02uT%02u:%02u:%02u",
                     rb.year, rb.month, rb.day, rb.hour, rb.minute, rb.second);
            cJSON_AddStringToObject(ack, "rtc_time", iso);
        }
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
    } else if (strcmp(type, "sensor_config") == 0) {
        const cJSON *off_it = cJSON_GetObjectItemCaseSensitive(root, "shtc3_offset_c");
        if (cJSON_IsNumber(off_it)) {
            save_sensor_config_to_nvs((float)off_it->valuedouble);
        }
        shtc3_reading_t env = {0};
        board_shtc3_read(&env);
        cJSON *ack = cJSON_CreateObject();
        cJSON_AddStringToObject(ack, "type", "sensor_config_ack");
        if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);
        cJSON_AddBoolToObject(ack, "ok", true);
        cJSON_AddNumberToObject(ack, "shtc3_offset_c", s_shtc3_offset_c);
        cJSON_AddBoolToObject(ack, "shtc3_valid", env.valid);
        if (env.valid) {
            cJSON_AddNumberToObject(ack, "temp_raw_c", env.raw_temperature_c);
            cJSON_AddNumberToObject(ack, "temp_c", env.temperature_c);
            cJSON_AddNumberToObject(ack, "humidity_pct", env.humidity_pct);
        }
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
    } else if (strcmp(type, "mode_set") == 0) {
        const cJSON *mid_item = cJSON_GetObjectItemCaseSensitive(root, "mode_id");
        const cJSON *mode_item = cJSON_GetObjectItemCaseSensitive(root, "mode");
        const uint32_t new_mid = cJSON_IsNumber(mid_item) ? (uint32_t)mid_item->valuedouble : 0;
        const char *new_mode = cJSON_IsString(mode_item) ? mode_item->valuestring : "work";
        const bool is_voice = (strcmp(new_mode, "voice") == 0);

        if (!is_voice) {
            // Leaving voice mode: stop playback & overlay cleanly BEFORE accepting PC work frames.
            // If standby KWS is enabled and not muted, keep AEC Opus uplink running seamlessly!
            if (s_kws_standby && !s_voice_muted) {
                aec_audio_voice_stream_stop(0, "exit_voice");
            } else {
                aec_audio_voice_stop();
            }
            local_ui_exit_voice();
        }
        st7305_panel_flush_and_wait_idle();

        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        s_mode_id = new_mid;
        strlcpy(s_mode_name, new_mode, sizeof(s_mode_name));
        s_voice_mode = is_voice;
        s_last_rx_hb_ms = now_ms;
        char lid_copy[48];
        strlcpy(lid_copy, s_link_id, sizeof(lid_copy));
        xSemaphoreGive(s_state_lock);

        board_buttons_set_voice_mode(is_voice);

        if (is_voice) {
            local_ui_voice_state_t vs;
            memset(&vs, 0, sizeof(vs));
            strlcpy(vs.state, "waking", sizeof(vs.state));
            strlcpy(vs.expression, "listening", sizeof(vs.expression));
            strlcpy(vs.title, "唤醒中…", sizeof(vs.title));
            strlcpy(vs.line1, "正在连接语音服务，请稍候…", sizeof(vs.line1));
            vs.muted = s_voice_muted;
            local_ui_enter_voice(&vs);
        }

        cJSON *ack = cJSON_CreateObject();
        cJSON_AddStringToObject(ack, "type", "mode_ready");
        if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);
        cJSON_AddStringToObject(ack, "link_id", lid_copy);
        cJSON_AddNumberToObject(ack, "mode_id", new_mid);
        cJSON_AddStringToObject(ack, "mode", new_mode);
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
        cJSON_Delete(ack);
    } else if (strcmp(type, "voice_ui") == 0) {
        local_ui_voice_state_t vs;
        parse_voice_ui_fields(root, &vs);
        if (s_voice_mode) {
            local_ui_update_voice(&vs);
        }
        if (req_id[0]) {
            cJSON *ack = cJSON_CreateObject();
            cJSON_AddStringToObject(ack, "type", "voice_ui_ack");
            cJSON_AddStringToObject(ack, "request_id", req_id);
            cJSON_AddBoolToObject(ack, "ok", s_voice_mode);
            send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
            cJSON_Delete(ack);
        }
    } else if (strcmp(type, "voice_notice") == 0) {
        const cJSON *hd = cJSON_GetObjectItemCaseSensitive(root, "header");
        const cJSON *ti = cJSON_GetObjectItemCaseSensitive(root, "title");
        const cJSON *dt = cJSON_GetObjectItemCaseSensitive(root, "detail");
        local_ui_show_notice(cJSON_IsString(hd) ? hd->valuestring : "语音提示",
                             cJSON_IsString(ti) ? ti->valuestring : "",
                             cJSON_IsString(dt) ? dt->valuestring : "");
        if (req_id[0]) {
            cJSON *ack = cJSON_CreateObject();
            cJSON_AddStringToObject(ack, "type", "voice_notice_ack");
            cJSON_AddStringToObject(ack, "request_id", req_id);
            cJSON_AddBoolToObject(ack, "ok", true);
            send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
            cJSON_Delete(ack);
        }
    } else if (strcmp(type, "voice_audio_start") == 0) {
        const cJSON *pcm_it = cJSON_GetObjectItemCaseSensitive(root, "pcm_debug");
        const cJSON *vol_it = cJSON_GetObjectItemCaseSensitive(root, "volume_db");
        const cJSON *mic_it = cJSON_GetObjectItemCaseSensitive(root, "mic_gain_db");
        const cJSON *ref_it = cJSON_GetObjectItemCaseSensitive(root, "ref_gain_db");
        const cJSON *nlp_it = cJSON_GetObjectItemCaseSensitive(root, "nlp_level");
        const cJSON *mut_it = cJSON_GetObjectItemCaseSensitive(root, "muted");

        const bool pcm_dbg = cJSON_IsBool(pcm_it) && cJSON_IsTrue(pcm_it);
        const float vol_db = cJSON_IsNumber(vol_it) ? (float)vol_it->valuedouble : -6.0f;
        const float mic_db = cJSON_IsNumber(mic_it) ? (float)mic_it->valuedouble : 24.0f;
        const float ref_db = cJSON_IsNumber(ref_it) ? (float)ref_it->valuedouble : 6.0f;
        const int nlp = cJSON_IsNumber(nlp_it) ? (int)nlp_it->valuedouble : 1;
        const bool muted = cJSON_IsBool(mut_it) ? cJSON_IsTrue(mut_it) : s_voice_muted;
        s_voice_muted = muted;

        voice_audio_callbacks_t cbs = {
            .on_audio_up = on_voice_audio_up,
            .on_playback_progress = on_voice_playback_progress,
            .on_playback_done = on_voice_playback_done,
            .on_playback_stopped = on_voice_playback_stopped,
            .on_mic_level = on_voice_mic_level,
            .on_spk_level = on_voice_spk_level,
            .ctx = NULL,
        };
        esp_err_t err = ESP_OK;
        // Seamless transition if standby KWS is already running the exact Opus MMR pipeline!
        if (!aec_audio_voice_is_running() || pcm_dbg || muted) {
            err = aec_audio_voice_start(&cbs, pcm_dbg, vol_db, mic_db, ref_db, nlp, muted);
        } else {
            aec_audio_voice_set_muted(false);
        }
        bool still_linked = false;
        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        still_linked = s_link_active;
        xSemaphoreGive(s_state_lock);
        if (!still_linked) {
            // Link dropped while starting audio: stop immediately and skip ACK
            stop_voice_local_cleanly();
            cJSON_Delete(root);
            return;
        }
        cJSON *ack = cJSON_CreateObject();
        cJSON_AddStringToObject(ack, "type", "voice_audio_start_ack");
        if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);
        cJSON_AddBoolToObject(ack, "ok", err == ESP_OK);
        if (err != ESP_OK) cJSON_AddStringToObject(ack, "error", esp_err_to_name(err));
        add_memory_stats(ack);
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
        cJSON_Delete(ack);
    } else if (strcmp(type, "voice_audio_stop") == 0) {
        voice_audio_stats_t vstats = {0};
        aec_audio_voice_get_stats(&vstats);
        if (s_kws_standby && !s_voice_muted) {
            aec_audio_voice_stream_stop(0, "voice_stop");
        } else {
            aec_audio_voice_stop();
        }
        cJSON *ack = cJSON_CreateObject();
        cJSON_AddStringToObject(ack, "type", "voice_audio_stop_ack");
        if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);
        cJSON_AddBoolToObject(ack, "ok", true);
        cJSON_AddNumberToObject(ack, "uplink_packets_sent", (double)vstats.uplink_packets_sent);
        cJSON_AddNumberToObject(ack, "downlink_packets_rx", (double)vstats.downlink_packets_rx);
        cJSON_AddNumberToObject(ack, "late_packets_dropped", (double)vstats.late_packets_dropped);
        cJSON_AddNumberToObject(ack, "tx_underruns", (double)vstats.tx_underruns);
        cJSON_AddNumberToObject(ack, "rx_overruns", (double)vstats.rx_overruns);
        add_memory_stats(ack);
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
        cJSON_Delete(ack);
    } else if (strcmp(type, "voice_kws_standby") == 0) {
        // Section 4.5 #1: While idle on work pages with trusted link & unmuted, stream AEC Opus uplink for PC KWS
        const cJSON *en_it = cJSON_GetObjectItemCaseSensitive(root, "enabled");
        const cJSON *vol_it = cJSON_GetObjectItemCaseSensitive(root, "volume_db");
        const cJSON *mic_it = cJSON_GetObjectItemCaseSensitive(root, "mic_gain_db");
        const cJSON *ref_it = cJSON_GetObjectItemCaseSensitive(root, "ref_gain_db");
        const cJSON *nlp_it = cJSON_GetObjectItemCaseSensitive(root, "nlp_level");
        const cJSON *mut_it = cJSON_GetObjectItemCaseSensitive(root, "muted");

        const bool en = cJSON_IsBool(en_it) && cJSON_IsTrue(en_it);
        if (cJSON_IsNumber(vol_it)) s_kws_vol_db = (float)vol_it->valuedouble;
        if (cJSON_IsNumber(mic_it)) s_kws_mic_db = (float)mic_it->valuedouble;
        if (cJSON_IsNumber(ref_it)) s_kws_ref_db = (float)ref_it->valuedouble;
        if (cJSON_IsNumber(nlp_it)) s_kws_nlp_level = (int)nlp_it->valuedouble;
        if (cJSON_IsBool(mut_it)) s_voice_muted = cJSON_IsTrue(mut_it);

        s_kws_standby = en;
        bool link_now = false;
        bool in_voice_now = false;
        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        link_now = s_link_active;
        in_voice_now = s_voice_mode;
        xSemaphoreGive(s_state_lock);

        esp_err_t err = ESP_OK;
        if (en && !s_voice_muted && link_now) {
            if (!aec_audio_voice_is_running()) {
                voice_audio_callbacks_t cbs = {
                    .on_audio_up = on_voice_audio_up,
                    .on_playback_progress = on_voice_playback_progress,
                    .on_playback_done = on_voice_playback_done,
                    .on_playback_stopped = on_voice_playback_stopped,
                    .on_mic_level = on_voice_mic_level,
                    .on_spk_level = on_voice_spk_level,
                    .ctx = NULL,
                };
                err = aec_audio_voice_start(&cbs, false, s_kws_vol_db, s_kws_mic_db,
                                            s_kws_ref_db, s_kws_nlp_level, false);
                xSemaphoreTake(s_state_lock, portMAX_DELAY);
                link_now = s_link_active;
                xSemaphoreGive(s_state_lock);
                if (!link_now) {
                    stop_voice_local_cleanly();
                    cJSON_Delete(root);
                    return;
                }
            } else {
                aec_audio_voice_set_muted(false);
            }
        } else if (!in_voice_now) {
            aec_audio_voice_stop();
        }

        if (req_id[0]) {
            cJSON *ack = cJSON_CreateObject();
            cJSON_AddStringToObject(ack, "type", "voice_kws_standby_ack");
            cJSON_AddStringToObject(ack, "request_id", req_id);
            cJSON_AddBoolToObject(ack, "ok", err == ESP_OK);
            cJSON_AddBoolToObject(ack, "enabled", s_kws_standby);
            cJSON_AddBoolToObject(ack, "running", aec_audio_voice_is_running());
            cJSON_AddBoolToObject(ack, "muted", s_voice_muted);
            add_memory_stats(ack);
            send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
            cJSON_Delete(ack);
        }
    } else if (strcmp(type, "voice_mute") == 0) {
        const cJSON *mut_it = cJSON_GetObjectItemCaseSensitive(root, "muted");
        const bool muted = cJSON_IsBool(mut_it) && cJSON_IsTrue(mut_it);
        s_voice_muted = muted;
        aec_audio_voice_set_muted(muted);
        if (muted && !s_voice_mode) {
            // Section 4.5 #1: Muting immediately stops standby mic uplink completely
            aec_audio_voice_stop();
        } else if (!muted && s_kws_standby && !s_voice_mode && s_link_active &&
                   !aec_audio_voice_is_running()) {
            voice_audio_callbacks_t cbs = {
                .on_audio_up = on_voice_audio_up,
                .on_playback_progress = on_voice_playback_progress,
                .on_playback_done = on_voice_playback_done,
                .on_playback_stopped = on_voice_playback_stopped,
                .on_mic_level = on_voice_mic_level,
                .on_spk_level = on_voice_spk_level,
                .ctx = NULL,
            };
            aec_audio_voice_start(&cbs, false, s_kws_vol_db, s_kws_mic_db,
                                  s_kws_ref_db, s_kws_nlp_level, false);
        }
        if (req_id[0]) {
            cJSON *ack = cJSON_CreateObject();
            cJSON_AddStringToObject(ack, "type", "voice_mute_ack");
            cJSON_AddStringToObject(ack, "request_id", req_id);
            cJSON_AddBoolToObject(ack, "ok", true);
            cJSON_AddBoolToObject(ack, "muted", muted);
            send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
            cJSON_Delete(ack);
        }
    } else if (strcmp(type, "audio_start") == 0) {
        const cJSON *sid_it = cJSON_GetObjectItemCaseSensitive(root, "stream_id");
        const uint32_t sid = cJSON_IsNumber(sid_it) ? (uint32_t)sid_it->valuedouble : 0;
        const bool ok = aec_audio_voice_stream_start(sid);
        if (req_id[0]) {
            cJSON *ack = cJSON_CreateObject();
            cJSON_AddStringToObject(ack, "type", "audio_start_ack");
            cJSON_AddStringToObject(ack, "request_id", req_id);
            cJSON_AddBoolToObject(ack, "ok", ok);
            cJSON_AddNumberToObject(ack, "stream_id", (double)sid);
            send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
            cJSON_Delete(ack);
        }
    } else if (strcmp(type, "audio_end") == 0) {
        const cJSON *sid_it = cJSON_GetObjectItemCaseSensitive(root, "stream_id");
        const uint32_t sid = cJSON_IsNumber(sid_it) ? (uint32_t)sid_it->valuedouble : 0;
        aec_audio_voice_stream_end(sid);
    } else if (strcmp(type, "audio_stop") == 0) {
        const cJSON *sid_it = cJSON_GetObjectItemCaseSensitive(root, "stream_id");
        const cJSON *rsn_it = cJSON_GetObjectItemCaseSensitive(root, "reason");
        const uint32_t sid = cJSON_IsNumber(sid_it) ? (uint32_t)sid_it->valuedouble : 0;
        const char *reason = cJSON_IsString(rsn_it) ? rsn_it->valuestring : "stop";
        aec_audio_voice_stream_stop(sid, reason);
        if (req_id[0]) {
            cJSON *ack = cJSON_CreateObject();
            cJSON_AddStringToObject(ack, "type", "audio_stop_ack");
            cJSON_AddStringToObject(ack, "request_id", req_id);
            cJSON_AddBoolToObject(ack, "ok", true);
            cJSON_AddNumberToObject(ack, "stream_id", (double)sid);
            send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
            cJSON_Delete(ack);
        }
    } else if (strcmp(type, "m3a_sim_button") == 0) {
        // Test helper: inject gesture through the exact board input event pipeline (verified link_id)
        const cJSON *gest_it = cJSON_GetObjectItemCaseSensitive(root, "gesture");
        const char *g = cJSON_IsString(gest_it) ? gest_it->valuestring : "";
        btn_event_t evt = BTN_EVT_NONE;
        if (strcmp(g, "boot_long") == 0) evt = BTN_EVT_BOOT_LONG;
        else if (strcmp(g, "boot_short") == 0) evt = BTN_EVT_BOOT_SHORT;
        else if (strcmp(g, "key_short") == 0) evt = BTN_EVT_KEY_SHORT;
        else if (strcmp(g, "key_long") == 0) evt = BTN_EVT_KEY_LONG;
        if (evt != BTN_EVT_NONE) {
            on_button_event(evt, now_ms, NULL);
        }
        if (req_id[0]) {
            cJSON *ack = cJSON_CreateObject();
            cJSON_AddStringToObject(ack, "type", "m3a_sim_button_ack");
            cJSON_AddStringToObject(ack, "request_id", req_id);
            cJSON_AddBoolToObject(ack, "ok", evt != BTN_EVT_NONE);
            send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_HIGH);
            cJSON_Delete(ack);
        }
    } else if (strcmp(type, "m0_audio_slot_probe") == 0 ||
               strcmp(type, "m0_audio_aec_bench") == 0 ||
               strcmp(type, "m0_budget_bench") == 0 ||
               strcmp(type, "m3b_emotion_catalog") == 0 ||
               strcmp(type, "m3b_emotion_perf") == 0 ||
               strcmp(type, "m3b_emotion_snapshot") == 0) {
        if (s_probe_running) {
            cJSON *ack = cJSON_CreateObject();
            cJSON_AddStringToObject(ack, "type", "probe_busy");
            if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);
            cJSON_AddBoolToObject(ack, "ok", false);
            send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
            cJSON_Delete(ack);
        } else {
            probe_req_t *pr = calloc(1, sizeof(probe_req_t));
            if (pr) {
                strlcpy(pr->req_id, req_id, sizeof(pr->req_id));
                if (strcmp(type, "m0_audio_slot_probe") == 0) strlcpy(pr->kind, "slot", sizeof(pr->kind));
                else if (strcmp(type, "m0_audio_aec_bench") == 0) strlcpy(pr->kind, "aec", sizeof(pr->kind));
                else if (strcmp(type, "m0_budget_bench") == 0) strlcpy(pr->kind, "budget", sizeof(pr->kind));
                else if (strcmp(type, "m3b_emotion_catalog") == 0) strlcpy(pr->kind, "m3b_catalog", sizeof(pr->kind));
                else if (strcmp(type, "m3b_emotion_perf") == 0) strlcpy(pr->kind, "m3b_perf", sizeof(pr->kind));
                else strlcpy(pr->kind, "m3b_snap", sizeof(pr->kind));

                const cJSON *fmt_it = cJSON_GetObjectItemCaseSensitive(root, "format");
                const cJSON *sk_it  = cJSON_GetObjectItemCaseSensitive(root, "skin");
                const cJSON *st_it  = cJSON_GetObjectItemCaseSensitive(root, "state");
                const cJSON *fx_it  = cJSON_GetObjectItemCaseSensitive(root, "effect");
                const cJSON *ti_it  = cJSON_GetObjectItemCaseSensitive(root, "title");
                const cJSON *l1_it  = cJSON_GetObjectItemCaseSensitive(root, "line1");
                const cJSON *l2_it  = cJSON_GetObjectItemCaseSensitive(root, "line2");
                const cJSON *vol_it = cJSON_GetObjectItemCaseSensitive(root, "volume_db");
                const cJSON *mic_it = cJSON_GetObjectItemCaseSensitive(root, "mic_gain_db");
                const cJSON *ref_it = cJSON_GetObjectItemCaseSensitive(root, "ref_gain_db");
                const cJSON *dur_it = cJSON_GetObjectItemCaseSensitive(root, "duration_ms");
                const cJSON *mut_it = cJSON_GetObjectItemCaseSensitive(root, "tx_muted");
                const cJSON *nlp_it = cJSON_GetObjectItemCaseSensitive(root, "nlp_level");

                strlcpy(pr->format, cJSON_IsString(fmt_it) ? fmt_it->valuestring : "MMR", sizeof(pr->format));
                strlcpy(pr->skin, cJSON_IsString(sk_it) ? sk_it->valuestring : "bot_emotion", sizeof(pr->skin));
                strlcpy(pr->state_name, cJSON_IsString(st_it) ? st_it->valuestring : "idle", sizeof(pr->state_name));
                if (cJSON_IsString(fx_it)) strlcpy(pr->effect_name, fx_it->valuestring, sizeof(pr->effect_name));
                strlcpy(pr->title, cJSON_IsString(ti_it) ? ti_it->valuestring : "M3b 预览", sizeof(pr->title));
                if (cJSON_IsString(l1_it)) strlcpy(pr->line1, l1_it->valuestring, sizeof(pr->line1));
                if (cJSON_IsString(l2_it)) strlcpy(pr->line2, l2_it->valuestring, sizeof(pr->line2));
                pr->volume_db = cJSON_IsNumber(vol_it) ? (float)vol_it->valuedouble : -6.0f;
                pr->mic_gain_db = cJSON_IsNumber(mic_it) ? (float)mic_it->valuedouble : 24.0f;
                pr->ref_gain_db = cJSON_IsNumber(ref_it) ? (float)ref_it->valuedouble : 6.0f;
                pr->duration_ms = cJSON_IsNumber(dur_it) ? (uint32_t)dur_it->valuedouble : 2400u;
                pr->tx_muted = cJSON_IsBool(mut_it) && cJSON_IsTrue(mut_it);
                pr->nlp_level = cJSON_IsNumber(nlp_it) ? (int)nlp_it->valuedouble : 1;

                s_probe_running = true;
                if (xTaskCreatePinnedToCoreWithCaps(probe_worker_task, "m3b_probe", 32768, pr, 4, NULL, 1,
                                                    MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT) != pdPASS) {
                    s_probe_running = false;
                    free(pr);
                }
            }
        }
    } else if (strcmp(type, "skills_sync.begin") == 0) {
        handle_skills_sync_begin(root, req_id);
    } else if (strcmp(type, "skills_sync.chunk") == 0) {
        handle_skills_sync_chunk(root, req_id);
    } else if (strcmp(type, "skills_sync.commit") == 0) {
        handle_skills_sync_commit(root, req_id);
    } else if (strcmp(type, "m1a_offline_nav") == 0) {
        const cJSON *act = cJSON_GetObjectItemCaseSensitive(root, "action");
        const char *a = cJSON_IsString(act) ? act->valuestring : "render";
        local_ui_env_t env;
        sample_ui_env(true, &env);
        if (strcmp(a, "next_page") == 0) local_ui_offline_next_page(&env);
        else if (strcmp(a, "next_group") == 0) local_ui_offline_next_group(&env);
        else local_ui_render_offline_skills(&env);

        local_ui_offline_state_t st = {0};
        local_ui_get_offline_state(&st);
        cJSON *ack = cJSON_CreateObject();
        cJSON_AddStringToObject(ack, "type", "m1a_offline_nav_ack");
        if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);
        cJSON_AddBoolToObject(ack, "ok", true);
        cJSON_AddNumberToObject(ack, "skills_version", st.skills_version);
        cJSON_AddNumberToObject(ack, "group_count", st.group_count);
        cJSON_AddNumberToObject(ack, "total_items", st.total_items);
        cJSON_AddNumberToObject(ack, "current_group", st.current_group);
        cJSON_AddNumberToObject(ack, "current_page", st.current_page);
        cJSON_AddNumberToObject(ack, "current_group_pages", st.current_group_pages);
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
    } else if (strcmp(type, "m1a_factory_reset_storage") == 0) {
        execute_factory_reset_storage();
        skill_cache_status_t lfs = {0};
        skill_cache_get_status(&lfs);
        local_ui_offline_state_t ui_st = {0};
        local_ui_get_offline_state(&ui_st);
        cJSON *ack = cJSON_CreateObject();
        cJSON_AddStringToObject(ack, "type", "m1a_factory_reset_storage_ack");
        if (req_id[0]) cJSON_AddStringToObject(ack, "request_id", req_id);
        cJSON_AddBoolToObject(ack, "ok", lfs.active_version == 0 && ui_st.group_count == 0);
        cJSON_AddNumberToObject(ack, "skills_version", lfs.active_version);
        cJSON_AddNumberToObject(ack, "group_count", ui_st.group_count);
        send_json_obj(PROTO_CH_CTRL_JSON, ack, USB_TX_PRIO_NORMAL);
        cJSON_Delete(ack);
    } else if (strcmp(type, "m0_get_stats") == 0) {
        send_stats_reply(req_id);
    } else if (strcmp(type, "m0_reset_stats") == 0) {
        st7305_panel_reset_stats();
        send_stats_reply(req_id);
    } else if (strcmp(type, "bye") == 0) {
        sync_rx_abort();
        stop_voice_local_cleanly();
        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        s_link_active = false;
        s_link_id[0] = '\0';
        xSemaphoreGive(s_state_lock);

        local_ui_env_t env;
        sample_ui_env(usb_link_is_connected(), &env);
        local_ui_render_offline_skills(&env);
    }

    cJSON_Delete(root);
}

static void on_usb_frame(const proto_frame_view_t *frame, void *ctx) {
    (void)ctx;
    const int64_t now_ms = esp_timer_get_time() / 1000;

    if (frame->channel == PROTO_CH_CTRL_JSON) {
        xSemaphoreTake(s_ctrl_op_lock, portMAX_DELAY);
        s_ctrl_busy = true;
        handle_ctrl_json(frame->payload, frame->len);
        const int64_t done_ms = esp_timer_get_time() / 1000;
        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        if (s_link_active) {
            s_last_rx_hb_ms = done_ms;
        }
        xSemaphoreGive(s_state_lock);
        s_ctrl_busy = false;
        xSemaphoreGive(s_ctrl_op_lock);
        return;
    }

    if (frame->channel == PROTO_CH_AUDIO_DOWN) {
        bool allow_audio = false;
        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        if (s_link_active) {
            allow_audio = s_voice_mode && !s_probe_running;
            s_last_rx_hb_ms = now_ms;
        }
        xSemaphoreGive(s_state_lock);
        if (allow_audio) {
            aec_audio_voice_push_downlink(frame->flags, frame->payload, frame->len);
        }
        return;
    }

    if (frame->channel == PROTO_CH_DISPLAY_FRAME) {
        uint32_t cur_mode = 0;
        bool active = false;
        bool in_voice = false;
        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        if (s_link_active) {
            active = true;
            in_voice = s_voice_mode;
            cur_mode = s_mode_id;
            s_last_rx_hb_ms = now_ms;
        }
        xSemaphoreGive(s_state_lock);

        // Section 4.1 #3: LVGL owns ST7305 exclusively during voice overlay; ignore PC display frames!
        if (!active || in_voice || s_probe_running) return;

        if (frame->flags == PROTO_DISPLAY_FLAG_RAW && frame->len == ST7305_FB_BYTES) {
            st7305_panel_submit_raw(frame->payload, frame->seq, cur_mode);
        } else if (frame->flags == PROTO_DISPLAY_FLAG_PACKBITS) {
            st7305_panel_submit_packbits(frame->payload, frame->len, frame->seq, cur_mode);
        }
    }
}

static void heartbeat_and_watchdog_task(void *arg) {
    (void)arg;
    int64_t last_hb_ms = 0;
    int64_t last_telemetry_ms = 0;
    int64_t last_offline_refresh_ms = 0;
    int usb_unplug_ticks = 0;

    while (true) {
        vTaskDelay(pdMS_TO_TICKS(WDOG_POLL_MS));
        const int64_t now_ms = esp_timer_get_time() / 1000;

        bool active = false;
        bool timed_out = false;
        char lid_copy[48] = {0};

        xSemaphoreTake(s_state_lock, portMAX_DELAY);
        if (s_link_active) {
            const bool usb_lost = !usb_link_is_connected();
            if (usb_lost) {
                usb_unplug_ticks++;
            } else {
                usb_unplug_ticks = 0;
            }
            const bool hb_expired = !s_ctrl_busy && (now_ms - s_last_rx_hb_ms > LINK_TIMEOUT_MS);
            if (hb_expired || usb_unplug_ticks >= 3) {
                s_link_active = false;
                s_link_id[0] = '\0';
                s_voice_mode = false;
                s_link_drops++;
                timed_out = true;
                usb_unplug_ticks = 0;
            } else {
                active = true;
                strlcpy(lid_copy, s_link_id, sizeof(lid_copy));
            }
        } else {
            usb_unplug_ticks = 0;
        }
        xSemaphoreGive(s_state_lock);

        if (timed_out) {
            // Step 1: Immediately silence speaker PA & stop stream without racing in-flight control ops
            aec_audio_voice_request_fast_stop();

            // Step 2: Wait for any in-flight handle_ctrl_json (e.g. skill_cache_commit or voice_audio_start)
            // to reach a safe point before freeing s_sync_rx / tearing down audio tasks!
            xSemaphoreTake(s_ctrl_op_lock, portMAX_DELAY);
            bool still_dropped = false;
            xSemaphoreTake(s_state_lock, portMAX_DELAY);
            still_dropped = !s_link_active;
            xSemaphoreGive(s_state_lock);

            if (still_dropped) {
                sync_rx_abort();
                stop_voice_local_cleanly();
                st7305_panel_flush_and_wait_idle();
                local_ui_env_t env;
                sample_ui_env(usb_link_is_connected(), &env);
                local_ui_render_offline_skills(&env);
                last_offline_refresh_ms = now_ms;
            }
            xSemaphoreGive(s_ctrl_op_lock);
            continue;
        }

        if (!active) {
            if (s_notice_active && now_ms >= s_notice_expire_ms) {
                s_notice_active = false;
                local_ui_env_t env;
                sample_ui_env(usb_link_is_connected(), &env);
                local_ui_render_offline_skills(&env);
                last_offline_refresh_ms = now_ms;
            } else if (!s_notice_active && now_ms - last_offline_refresh_ms >= 30000) {
                // Keep offline screen alive (ticks RTC clock & temp/humidity)
                last_offline_refresh_ms = now_ms;
                local_ui_env_t env;
                sample_ui_env(usb_link_is_connected(), &env);
                local_ui_render_offline_skills(&env);
            }
            continue;
        }

        if (active && (now_ms - last_hb_ms >= HEARTBEAT_MS)) {
            last_hb_ms = now_ms;
            cJSON *hb = cJSON_CreateObject();
            cJSON_AddStringToObject(hb, "type", "heartbeat");
            cJSON_AddStringToObject(hb, "link_id", lid_copy);
            cJSON_AddNumberToObject(hb, "uptime_ms", (double)now_ms);
            send_json_obj(PROTO_CH_CTRL_JSON, hb, USB_TX_PRIO_HIGH);
            cJSON_Delete(hb);

            if (now_ms - last_telemetry_ms >= 5000 && !s_probe_running) {
                last_telemetry_ms = now_ms;
                shtc3_reading_t env = {0};
                rtc_datetime_t rtc = {0};
                board_shtc3_read(&env);
                board_rtc_read(&rtc);

                cJSON *tel = cJSON_CreateObject();
                cJSON_AddStringToObject(tel, "type", "telemetry");
                cJSON_AddStringToObject(tel, "link_id", lid_copy);
                cJSON_AddBoolToObject(tel, "shtc3_valid", env.valid);
                cJSON_AddNumberToObject(tel, "shtc3_offset_c", s_shtc3_offset_c);
                if (env.valid) {
                    cJSON_AddNumberToObject(tel, "temp_raw_c", env.raw_temperature_c);
                    cJSON_AddNumberToObject(tel, "temp_c", env.temperature_c);
                    cJSON_AddNumberToObject(tel, "humidity_pct", env.humidity_pct);
                }
                cJSON_AddBoolToObject(tel, "rtc_valid", rtc.valid);
                if (rtc.valid) {
                    char iso[32];
                    snprintf(iso, sizeof(iso), "%04u-%02u-%02uT%02u:%02u:%02u",
                             rtc.year, rtc.month, rtc.day, rtc.hour, rtc.minute, rtc.second);
                    cJSON_AddStringToObject(tel, "rtc_time", iso);
                }
                send_json_obj(PROTO_CH_CTRL_JSON, tel, USB_TX_PRIO_LOW);
                cJSON_Delete(tel);
            }
        }
    }
}

void app_main(void) {
    esp_err_t ret = nvs_flash_init();
    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        ESP_ERROR_CHECK(nvs_flash_erase());
        ret = nvs_flash_init();
    }
    ESP_ERROR_CHECK(ret);

    s_state_lock = xSemaphoreCreateMutex();
    s_ctrl_op_lock = xSemaphoreCreateMutex();
    s_self_test_ok = run_boot_protocol_selftest();
    init_device_id();

    ESP_LOGI(TAG, "rlcd-deck %s device_id=%s self_test=%s",
             FW_VERSION, s_device_id, s_self_test_ok ? "PASS" : "FAIL");

    ESP_ERROR_CHECK(board_peripherals_init(on_button_event, NULL));
    load_sensor_config_from_nvs();
    ESP_ERROR_CHECK(st7305_panel_init(PANEL_SPI_HZ, on_frame_done, NULL));
    skill_cache_init();
    ESP_ERROR_CHECK(local_ui_init());

    // Immediately render committed offline Skill list (or onboarding/fault screen) on cold boot!
    local_ui_env_t env;
    sample_ui_env(usb_link_is_connected(), &env);
    local_ui_render_offline_skills(&env);

    ESP_ERROR_CHECK(usb_link_init(on_usb_frame, NULL));
    xTaskCreatePinnedToCore(heartbeat_and_watchdog_task, "hb_wdog", 4096, NULL, 5, NULL, 0);
}
