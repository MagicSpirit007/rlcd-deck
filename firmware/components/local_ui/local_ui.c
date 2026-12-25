#include "local_ui.h"
#include "bot_emotion.h"
#include "skill_cache.h"
#include "st7305_panel.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "cJSON.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"
#include "lvgl.h"
#include "nvs.h"
#include "src/libs/thorvg/thorvg_capi.h"

#define TAG "local_ui"

#define UI_W         400
#define UI_H         300
#define UI_NVS_NS    "rlcd_ui"

extern const lv_font_t rlcd_font_cjk_16;
// Use rlcd_font_cjk_16 directly: its native LVGL 9.5 fallback chain is
// rlcd_font_cjk_16 (10,841 1-bit Unifont CJK/symbols) -> lv_font_montserrat_14 (ASCII)
// -> LVGL built-in LV_USE_FONT_PLACEHOLDER visible box for any missing glyph (e.g. 龘).
#define RLCD_UI_FONT (&rlcd_font_cjk_16)

typedef struct {
    char cmd[52];
    char desc[128];
} offline_skill_item_t;

typedef struct {
    char name[40];
    offline_skill_item_t *items;
    uint32_t item_count;
} offline_skill_group_t;

static lv_display_t *s_disp = NULL;
static uint8_t *s_lv_draw_buf = NULL;
static uint8_t *s_st7305_fb = NULL;
static SemaphoreHandle_t s_ui_lock = NULL;
static QueueHandle_t s_ui_queue = NULL;
static SemaphoreHandle_t s_init_sem = NULL;
static TaskHandle_t s_ui_task = NULL;
static bool s_inited = false;
static uint16_t s_lv_seq = 1;

typedef enum {
    UI_CMD_RENDER_SKILLS = 1,
    UI_CMD_SHOW_NOTICE = 2,
    UI_CMD_ENTER_VOICE = 3,
    UI_CMD_UPDATE_VOICE = 4,
    UI_CMD_EXIT_VOICE = 5,
} ui_cmd_type_t;

typedef struct {
    ui_cmd_type_t type;
    local_ui_env_t env;
    bool has_env;
    char header[48];
    char title[80];
    char detail[192];
    local_ui_voice_state_t voice;
} ui_cmd_t;

static volatile bool s_voice_active = false;
static local_ui_voice_state_t s_voice_state;
static local_ui_voice_state_t s_voice_chrome_cache;
static bool s_voice_chrome_valid = false;
static bool s_suppress_lv_spi = false;
static int64_t s_voice_last_step_us = 0;
static volatile uint8_t s_voice_live_mic_level = 0;
static volatile uint8_t s_voice_live_spk_level = 0;

// Persistent LVGL widgets for zero-rebuild voice chrome updates (prevents animation stalls!)
static lv_obj_t *s_v_hdr_left = NULL;
static lv_obj_t *s_v_hdr_right = NULL;
static lv_obj_t *s_v_sub1 = NULL;
static lv_obj_t *s_v_sub2 = NULL;

static uint8_t s_offline_view = 0;  // 0 = offline Skill list, 1 = offline Clock & Env dashboard

static offline_skill_group_t *s_groups = NULL;
static uint32_t s_group_count = 0;
static uint32_t s_total_items = 0;
static uint32_t s_cur_group = 0;
static uint32_t s_cur_page = 0;
static uint32_t s_loaded_version = 0;

static uint32_t lv_tick_cb(void) {
    return (uint32_t)(esp_timer_get_time() / 1000);
}

static void lv_flush_cb(lv_display_t *disp, const lv_area_t *area, uint8_t *px_map) {
    const int32_t w = area->x2 - area->x1 + 1;
    for (int32_t y = area->y1; y <= area->y2; ++y) {
        const uint8_t *row = px_map + (size_t)(y - area->y1) * (size_t)w;
        for (int32_t x = area->x1; x <= area->x2; ++x) {
            const bool is_white = (row[x - area->x1] >= 128u);
            st7305_set_pixel_landscape(s_st7305_fb, (uint16_t)x, (uint16_t)y, is_white);
        }
    }
    if (lv_display_flush_is_last(disp) && !s_suppress_lv_spi) {
        st7305_panel_submit_raw(s_st7305_fb, s_lv_seq++, 0);
    }
    lv_display_flush_ready(disp);
}

static void free_loaded_skills(void) {
    if (s_groups) {
        for (uint32_t i = 0; i < s_group_count; ++i) {
            free(s_groups[i].items);
        }
        free(s_groups);
        s_groups = NULL;
    }
    s_group_count = 0;
    s_total_items = 0;
    s_loaded_version = 0;
}

static uint32_t pages_for_group(uint32_t group_idx) {
    if (group_idx >= s_group_count || s_groups[group_idx].item_count == 0) return 1u;
    return (s_groups[group_idx].item_count + OFFLINE_ITEMS_PER_PAGE - 1u) / OFFLINE_ITEMS_PER_PAGE;
}

static void save_nav_to_nvs(void) {
    nvs_handle_t h = 0;
    if (nvs_open(UI_NVS_NS, NVS_READWRITE, &h) == ESP_OK) {
        nvs_set_u32(h, "grp", s_cur_group);
        nvs_set_u32(h, "pg", s_cur_page);
        nvs_commit(h);
        nvs_close(h);
    }
}

static void load_nav_from_nvs(void) {
    nvs_handle_t h = 0;
    if (nvs_open(UI_NVS_NS, NVS_READONLY, &h) == ESP_OK) {
        uint32_t g = 0, p = 0;
        if (nvs_get_u32(h, "grp", &g) == ESP_OK) s_cur_group = g;
        if (nvs_get_u32(h, "pg", &p) == ESP_OK) s_cur_page = p;
        nvs_close(h);
    }
}

static void clamp_nav_indices(void) {
    if (s_group_count == 0) {
        s_cur_group = 0;
        s_cur_page = 0;
        return;
    }
    if (s_cur_group >= s_group_count) {
        s_cur_group = 0;
        s_cur_page = 0;
    }
    const uint32_t max_pages = pages_for_group(s_cur_group);
    if (s_cur_page >= max_pages) {
        s_cur_page = 0;
    }
}

static void render_offline_skills_locked(const local_ui_env_t *env);
static void show_notice_locked(const char *header, const char *title, const char *detail);
static void render_voice_chrome_locked(const local_ui_voice_state_t *vs);
static void update_voice_chrome_incremental_locked(const local_ui_voice_state_t *vs);
static void render_voice_frame_locked(uint32_t delta_us, bool force_chrome, bool force_full_pack);

static void reset_voice_widget_ptrs(void) {
    s_v_hdr_left = NULL;
    s_v_hdr_right = NULL;
    s_v_sub1 = NULL;
    s_v_sub2 = NULL;
    s_voice_chrome_valid = false;
}

static bool voice_chrome_changed(const local_ui_voice_state_t *a, const local_ui_voice_state_t *b) {
    if (!s_voice_chrome_valid || !s_v_hdr_left) return true;
    return strcmp(a->title, b->title) != 0 ||
           strcmp(a->expression, b->expression) != 0 ||
           strcmp(a->state, b->state) != 0 ||
           strcmp(a->line1, b->line1) != 0 ||
           strcmp(a->line2, b->line2) != 0 ||
           a->muted != b->muted;
}

static void local_ui_task(void *arg) {
    (void)arg;
    lv_init();
    lv_tick_set_cb(lv_tick_cb);

    const size_t draw_bytes = (size_t)UI_W * (size_t)UI_H;
    s_lv_draw_buf = heap_caps_malloc(draw_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s_st7305_fb = heap_caps_malloc(ST7305_FB_BYTES, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (s_lv_draw_buf && s_st7305_fb) {
        memset(s_st7305_fb, 0xFF, ST7305_FB_BYTES);
        s_disp = lv_display_create(UI_W, UI_H);
        lv_display_set_color_format(s_disp, LV_COLOR_FORMAT_L8);
        lv_display_set_buffers(s_disp, s_lv_draw_buf, NULL, draw_bytes, LV_DISPLAY_RENDER_MODE_PARTIAL);
        lv_display_set_flush_cb(s_disp, lv_flush_cb);
        s_inited = true;
    }
    xSemaphoreGive(s_init_sem);

    ui_cmd_t cmd;
    while (s_inited) {
        // Smart frame pacing: target smooth ~30-35 FPS during voice overlay without double-sleeping
        TickType_t wait_ticks = pdMS_TO_TICKS(120);
        if (s_voice_active) {
            const int64_t now_us = esp_timer_get_time();
            const int64_t elapsed_ms = (now_us > s_voice_last_step_us)
                                           ? ((now_us - s_voice_last_step_us) / 1000LL)
                                           : 0;
            const int64_t rem_ms = 28 - elapsed_ms;
            wait_ticks = (rem_ms > 2) ? pdMS_TO_TICKS((uint32_t)rem_ms) : 1;
        }

        if (xQueueReceive(s_ui_queue, &cmd, wait_ticks) == pdTRUE) {
            // Safe coalescing: NEVER drop ENTER/EXIT transitions, and preserve newest effect_seq!
            ui_cmd_t newer;
            while (cmd.type != UI_CMD_ENTER_VOICE &&
                   cmd.type != UI_CMD_EXIT_VOICE &&
                   xQueuePeek(s_ui_queue, &newer, 0) == pdTRUE) {
                if (newer.type == UI_CMD_ENTER_VOICE || newer.type == UI_CMD_EXIT_VOICE) {
                    break;
                }
                xQueueReceive(s_ui_queue, &newer, 0);
                if (cmd.type == UI_CMD_UPDATE_VOICE && newer.type == UI_CMD_UPDATE_VOICE) {
                    if (cmd.voice.effect[0] &&
                        (!newer.voice.effect[0] || cmd.voice.effect_seq > newer.voice.effect_seq)) {
                        strlcpy(newer.voice.effect, cmd.voice.effect, sizeof(newer.voice.effect));
                        newer.voice.effect_seq = cmd.voice.effect_seq;
                    }
                }
                cmd = newer;
            }

            xSemaphoreTake(s_ui_lock, portMAX_DELAY);
            if (cmd.type == UI_CMD_RENDER_SKILLS) {
                s_voice_active = false;
                reset_voice_widget_ptrs();
                render_offline_skills_locked(cmd.has_env ? &cmd.env : NULL);
            } else if (cmd.type == UI_CMD_SHOW_NOTICE) {
                s_voice_active = false;
                reset_voice_widget_ptrs();
                show_notice_locked(cmd.header, cmd.title, cmd.detail);
            } else if (cmd.type == UI_CMD_ENTER_VOICE) {
                bot_emotion_init();
                bot_emotion_reset_voice_state();
                s_voice_active = true;
                s_voice_state = cmd.voice;
                reset_voice_widget_ptrs();
                s_voice_last_step_us = esp_timer_get_time();
                bot_emotion_set_skin(bot_emotion_parse_skin(s_voice_state.skin));
                bot_emotion_apply_voice_state(s_voice_state.state, s_voice_state.expression,
                                              s_voice_state.effect, s_voice_state.effect_seq,
                                              s_voice_state.muted, s_voice_live_mic_level);
                bot_emotion_set_live_levels(s_voice_live_mic_level, s_voice_live_spk_level);
                render_voice_frame_locked(0, true, true);
            } else if (cmd.type == UI_CMD_UPDATE_VOICE) {
                if (s_voice_active) {
                    const bool need_chrome = voice_chrome_changed(&cmd.voice, &s_voice_chrome_cache);
                    const bool skin_changed = (strcmp(cmd.voice.skin, s_voice_state.skin) != 0);
                    s_voice_state = cmd.voice;
                    s_voice_state.mic_level = s_voice_live_mic_level;
                    bot_emotion_set_skin(bot_emotion_parse_skin(s_voice_state.skin));
                    bot_emotion_apply_voice_state(s_voice_state.state, s_voice_state.expression,
                                                  s_voice_state.effect, s_voice_state.effect_seq,
                                                  s_voice_state.muted, s_voice_live_mic_level);
                    bot_emotion_set_live_levels(s_voice_live_mic_level, s_voice_live_spk_level);
                    if (need_chrome) {
                        update_voice_chrome_incremental_locked(&s_voice_state);
                    }
                    const int64_t now_us = esp_timer_get_time();
                    uint32_t dt_us = (now_us > s_voice_last_step_us)
                                         ? (uint32_t)(now_us - s_voice_last_step_us)
                                         : 16000u;
                    if (dt_us > 100000u) dt_us = 100000u;
                    s_voice_last_step_us = now_us;
                    render_voice_frame_locked(dt_us, false, skin_changed);
                }
            } else if (cmd.type == UI_CMD_EXIT_VOICE) {
                s_voice_active = false;
                reset_voice_widget_ptrs();
            }
            xSemaphoreGive(s_ui_lock);
        } else if (s_voice_active) {
            xSemaphoreTake(s_ui_lock, portMAX_DELAY);
            if (s_voice_active) {
                const int64_t now_us = esp_timer_get_time();
                uint32_t dt_us = (now_us > s_voice_last_step_us)
                                     ? (uint32_t)(now_us - s_voice_last_step_us)
                                     : 28000u;
                if (dt_us < 8334u) dt_us = 8334u;
                if (dt_us > 100000u) dt_us = 100000u;
                s_voice_last_step_us = now_us;
                // Only update live mic/speaker levels on animation tick — NEVER reset expression state!
                bot_emotion_set_live_levels(s_voice_live_mic_level, s_voice_live_spk_level);
                render_voice_frame_locked(dt_us, false, false);
            }
            xSemaphoreGive(s_ui_lock);
        }
    }
    vTaskDelete(NULL);
}

esp_err_t local_ui_init(void) {
    if (s_inited) return ESP_OK;

    s_ui_lock = xSemaphoreCreateMutex();
    s_ui_queue = xQueueCreate(8, sizeof(ui_cmd_t));
    s_init_sem = xSemaphoreCreateBinary();
    if (!s_ui_lock || !s_ui_queue || !s_init_sem) return ESP_ERR_NO_MEM;

    // Dedicated 26 KiB internal DRAM stack task on Core 1 (prio 5) owns ALL LVGL + BotEmotionLVGL rendering
    // (audio DSP runs on Core 0, giving ThorVG smooth ~30+ FPS headroom!)
    BaseType_t ok = xTaskCreatePinnedToCore(local_ui_task, "lvgl_ui", 26624, NULL, 5, &s_ui_task, 1);
    if (ok != pdPASS) return ESP_ERR_NO_MEM;

    xSemaphoreTake(s_init_sem, pdMS_TO_TICKS(3000));
    if (!s_inited) return ESP_ERR_NO_MEM;

    load_nav_from_nvs();
    local_ui_reload_skills();
    ESP_LOGI(TAG, "LVGL 9.5 initialized on dedicated 12KB Core 1 task (10,841-glyph 1-bit Unifont CJK)");
    return ESP_OK;
}

void local_ui_reload_skills(void) {
    if (!s_inited) return;
    xSemaphoreTake(s_ui_lock, portMAX_DELAY);

    free_loaded_skills();

    skill_cache_status_t st = {0};
    skill_cache_get_status(&st);
    s_loaded_version = st.active_version;

    size_t len = 0;
    char *json_str = skill_cache_load_active(&len);
    if (json_str && len > 0) {
        cJSON *root = cJSON_ParseWithLength(json_str, len);
        free(json_str);
        if (root && cJSON_IsObject(root)) {
            const cJSON *groups = cJSON_GetObjectItemCaseSensitive(root, "groups");
            if (cJSON_IsArray(groups)) {
                const int gc = cJSON_GetArraySize(groups);
                if (gc > 0) {
                    s_groups = calloc((size_t)gc, sizeof(offline_skill_group_t));
                    if (s_groups) {
                        uint32_t out_g = 0;
                        for (int gi = 0; gi < gc; ++gi) {
                            const cJSON *gobj = cJSON_GetArrayItem(groups, gi);
                            if (!cJSON_IsObject(gobj)) continue;
                            const cJSON *gname = cJSON_GetObjectItemCaseSensitive(gobj, "name");
                            const cJSON *items = cJSON_GetObjectItemCaseSensitive(gobj, "items");
                            strlcpy(s_groups[out_g].name,
                                    cJSON_IsString(gname) && gname->valuestring[0] ? gname->valuestring : "分组",
                                    sizeof(s_groups[out_g].name));
                            if (cJSON_IsArray(items)) {
                                const int ic = cJSON_GetArraySize(items);
                                if (ic > 0) {
                                    s_groups[out_g].items = calloc((size_t)ic, sizeof(offline_skill_item_t));
                                    if (s_groups[out_g].items) {
                                        uint32_t out_i = 0;
                                        for (int ii = 0; ii < ic; ++ii) {
                                            const cJSON *iobj = cJSON_GetArrayItem(items, ii);
                                            if (!cJSON_IsObject(iobj)) continue;
                                            const cJSON *cmd = cJSON_GetObjectItemCaseSensitive(iobj, "cmd");
                                            const cJSON *desc = cJSON_GetObjectItemCaseSensitive(iobj, "desc");
                                            strlcpy(s_groups[out_g].items[out_i].cmd,
                                                    cJSON_IsString(cmd) ? cmd->valuestring : "",
                                                    sizeof(s_groups[out_g].items[out_i].cmd));
                                            strlcpy(s_groups[out_g].items[out_i].desc,
                                                    cJSON_IsString(desc) ? desc->valuestring : "",
                                                    sizeof(s_groups[out_g].items[out_i].desc));
                                            out_i++;
                                            s_total_items++;
                                        }
                                        s_groups[out_g].item_count = out_i;
                                    }
                                }
                            }
                            out_g++;
                        }
                        s_group_count = out_g;
                    }
                }
            }
            cJSON_Delete(root);
        } else if (root) {
            cJSON_Delete(root);
        }
    } else if (json_str) {
        free(json_str);
    }

    clamp_nav_indices();
    xSemaphoreGive(s_ui_lock);
}

static lv_obj_t *make_label(lv_obj_t *parent, const char *text, int x, int y, int w, bool white_on_black) {
    lv_obj_t *lbl = lv_label_create(parent);
    lv_obj_set_style_text_font(lbl, RLCD_UI_FONT, 0);
    lv_obj_set_style_text_color(lbl, white_on_black ? lv_color_white() : lv_color_black(), 0);
    if (w > 0) {
        lv_obj_set_width(lbl, w);
        lv_obj_set_height(lbl, 17);
        lv_label_set_long_mode(lbl, LV_LABEL_LONG_DOT);
    }
    lv_obj_set_pos(lbl, x, y);
    lv_label_set_text(lbl, text ? text : "");
    return lbl;
}

static void draw_hline(lv_obj_t *parent, int x, int y, int w, int h) {
    lv_obj_t *line = lv_obj_create(parent);
    lv_obj_remove_style_all(line);
    lv_obj_set_size(line, w, h);
    lv_obj_set_pos(line, x, y);
    lv_obj_set_style_bg_color(line, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(line, LV_OPA_COVER, 0);
}

// Shared offline chrome uses the same 12 px margins as the USB work pages.
static lv_obj_t *offline_header(lv_obj_t *scr) {
    lv_obj_clean(scr);
    lv_obj_set_style_bg_color(scr, lv_color_white(), 0);
    lv_obj_set_style_bg_opa(scr, LV_OPA_COVER, 0);
    lv_obj_t *hdr = lv_obj_create(scr);
    lv_obj_remove_style_all(hdr);
    lv_obj_set_size(hdr, UI_W, 34);
    lv_obj_set_pos(hdr, 0, 0);
    lv_obj_set_style_bg_color(hdr, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(hdr, LV_OPA_COVER, 0);
    return hdr;
}

static void offline_right(lv_obj_t *parent, const char *text, int x, int y, bool inverted) {
    lv_obj_t *lbl = make_label(parent, text, x, y, UI_W - 12 - x, inverted);
    lv_obj_set_style_text_align(lbl, LV_TEXT_ALIGN_RIGHT, 0);
}

// Seven-segment digits avoid a second large font. Each segment is an integer
// rectangle on the 1-bit grid. Unknown time has four dashes, never 00:00.
static void clock_digit(lv_obj_t *scr, int x, int y, char ch) {
    static const uint8_t masks[10] = {0x3f, 0x06, 0x5b, 0x4f, 0x66, 0x6d, 0x7d, 0x07, 0x7f, 0x6f};
    static const uint8_t seg[7][4] = {
        { 5,  0, 38, 8}, {40,  5, 8, 36}, {40, 47, 8, 36},
        { 5, 80, 38, 8}, { 0, 47, 8, 36}, { 0,  5, 8, 36}, {5, 40, 38, 8},
    };
    const uint8_t mask = (ch >= '0' && ch <= '9') ? masks[ch - '0'] : 0x40;
    for (unsigned i = 0; i < 7; ++i) {
        if (mask & (1u << i)) draw_hline(scr, x + seg[i][0], y + seg[i][1], seg[i][2], seg[i][3]);
    }
}

static void render_offline_env_view_locked(const local_ui_env_t *env) {
    lv_obj_t *scr = lv_screen_active();
    lv_obj_t *hdr = offline_header(scr);
    make_label(hdr, "时钟与环境", 12, 8, 220, true);
    offline_right(hdr, "离线  /  02", 240, 8, true);

    const bool synced = env && env->rtc_valid && env->rtc_hhmm[2] == ':' && env->rtc_hhmm[4];
    const char *t = synced ? env->rtc_hhmm : "--:--";
    clock_digit(scr, 72, 68, t[0]);
    clock_digit(scr, 132, 68, t[1]);
    draw_hline(scr, 195, 90, 10, 10);
    draw_hline(scr, 195, 124, 10, 10);
    clock_digit(scr, 220, 68, t[3]);
    clock_digit(scr, 280, 68, t[4]);

    draw_hline(scr, 12, 190, UI_W - 24, 2);
    make_label(scr, "温度 / 湿度", 12, 222, 116, false);
    char climate[48];
    if (env && env->shtc3_valid) {
        snprintf(climate, sizeof(climate), "%.1f°C    /    %.0f%% RH", env->temp_c, env->humidity_pct);
    } else {
        strlcpy(climate, "传感器未响应", sizeof(climate));
    }
    offline_right(scr, climate, 140, 222, false);
    draw_hline(scr, 12, 270, UI_W - 24, 1);
    make_label(scr, "左键返回技能", 12, 277, 142, false);
    offline_right(scr, synced ? "RLCD DECK" : "连接电脑自动校时", 160, 277, false);
    lv_refr_now(s_disp);
    st7305_panel_wait_done();
}

static void render_offline_skills_locked(const local_ui_env_t *env) {
    if (s_offline_view == 1) {
        render_offline_env_view_locked(env);
        return;
    }

    skill_cache_status_t lfs = {0};
    skill_cache_get_status(&lfs);
    lv_obj_t *scr = lv_screen_active();
    lv_obj_t *hdr = offline_header(scr);

    // Case 1: Storage read/mount fault (NEVER auto-formatted!)
    if (lfs.corrupted || !lfs.mounted) {
        make_label(hdr, "RLCD DECK  /  存储读取异常", 12, 8, 376, true);
        lv_obj_t *box = lv_label_create(scr);
        lv_obj_set_style_text_font(box, RLCD_UI_FONT, 0);
        lv_obj_set_style_text_color(box, lv_color_black(), 0);
        lv_obj_set_width(box, 372);
        lv_obj_set_pos(box, 14, 52);
        lv_label_set_text(box,
            "本地 LittleFS 分区挂载失败，为保护数据未自动格式化。\n\n"
            "请连接 PC 伴侣排查存储状态，或同时按住左键+右键\n"
            "持续 10 秒松开后执行恢复出厂。");
        lv_refr_now(s_disp);
        st7305_panel_wait_done();
        return;
    }

    // First boot: keep the steps short enough for one line per row.
    if (s_group_count == 0 || s_total_items == 0) {
        make_label(hdr, "RLCD DECK", 12, 8, 222, true);
        offline_right(hdr, "离线  /  01", 240, 8, true);
        make_label(scr, "还没有同步技能清单", 12, 62, 376, false);
        draw_hline(scr, 12, 96, 376, 2);
        make_label(scr, "01     用 USB 连接电脑并启动伴侣", 12, 119, 376, false);
        make_label(scr, "02     在控制台打开“技能清单”", 12, 162, 376, false);
        make_label(scr, "03     添加条目，点击“同步到设备”", 12, 205, 376, false);
    } else {
        clamp_nav_indices();
        const offline_skill_group_t *grp = &s_groups[s_cur_group];
        const uint32_t page_cnt = pages_for_group(s_cur_group);
        make_label(hdr, grp->name, 12, 8, 204, true);
        char counter[64];
        snprintf(counter, sizeof(counter), "%u/%u 组   %u/%u 页",
                 (unsigned)(s_cur_group + 1u), (unsigned)s_group_count,
                 (unsigned)(s_cur_page + 1u), (unsigned)page_cnt);
        offline_right(hdr, counter, 222, 8, true);

        const uint32_t start = s_cur_page * OFFLINE_ITEMS_PER_PAGE;
        if (!grp->item_count) make_label(scr, "当前分组为空，双击右键切组", 12, 144, 376, false);
        for (uint32_t i = 0; i < OFFLINE_ITEMS_PER_PAGE && start + i < grp->item_count; ++i) {
            const offline_skill_item_t *it = &grp->items[start + i];
            const int y = 38 + (int)i * 38;
            char index[12];
            snprintf(index, sizeof(index), "%02u", (unsigned)(start + i + 1u));
            draw_hline(scr, 12, y + 8, 28, 22);
            lv_obj_t *num = make_label(scr, index, 12, y + 11, 28, true);
            lv_obj_set_style_text_align(num, LV_TEXT_ALIGN_CENTER, 0);
            make_label(scr, it->cmd[0] ? it->cmd : "(空)", 49, y + 11, 99, false);
            lv_point_t content_size;
            lv_text_get_size(&content_size, it->desc, RLCD_UI_FONT, 0, 0, 232, LV_TEXT_FLAG_NONE);
            lv_obj_t *summary = make_label(scr, it->desc, 156, y + (content_size.y > 17 ? 2 : 11), 0, false);
            lv_obj_set_size(summary, 232, 34);
            lv_obj_set_style_text_line_space(summary, 0, 0);
            lv_label_set_long_mode(summary, LV_LABEL_LONG_DOT);
        }
    }

    draw_hline(scr, 12, 270, 376, 1);
    make_label(scr, s_total_items ? "左键时钟   右键翻页   双击切组" : "左键查看时钟",
               12, 277, 225, false);
    char foot[56];
    if (env && env->shtc3_valid) {
        snprintf(foot, sizeof(foot), "离线   %.1f°C", env->temp_c);
    } else {
        strlcpy(foot, "离线", sizeof(foot));
    }
    offline_right(scr, foot, 240, 277, false);

    lv_refr_now(s_disp);
    st7305_panel_wait_done();
}

static void enqueue_render_skills(const local_ui_env_t *env) {
    if (!s_ui_queue) return;
    ui_cmd_t cmd;
    memset(&cmd, 0, sizeof(cmd));
    cmd.type = UI_CMD_RENDER_SKILLS;
    if (env) {
        cmd.env = *env;
        cmd.has_env = true;
    }
    xQueueSend(s_ui_queue, &cmd, 0);
}

void local_ui_render_offline_skills(const local_ui_env_t *env) {
    if (!s_inited) return;
    enqueue_render_skills(env);
}

void local_ui_offline_next_page(const local_ui_env_t *env) {
    if (!s_inited) return;
    xSemaphoreTake(s_ui_lock, portMAX_DELAY);
    s_offline_view = 0;
    if (s_group_count > 0) {
        const uint32_t page_cnt = pages_for_group(s_cur_group);
        s_cur_page = (s_cur_page + 1u) % page_cnt;
        save_nav_to_nvs();
    }
    xSemaphoreGive(s_ui_lock);
    enqueue_render_skills(env);
}

void local_ui_offline_next_group(const local_ui_env_t *env) {
    if (!s_inited) return;
    xSemaphoreTake(s_ui_lock, portMAX_DELAY);
    s_offline_view = 0;
    if (s_group_count > 0) {
        s_cur_group = (s_cur_group + 1u) % s_group_count;
        s_cur_page = 0;
        save_nav_to_nvs();
    }
    xSemaphoreGive(s_ui_lock);
    enqueue_render_skills(env);
}

void local_ui_offline_toggle_view(const local_ui_env_t *env) {
    if (!s_inited) return;
    xSemaphoreTake(s_ui_lock, portMAX_DELAY);
    s_offline_view = (s_offline_view == 0) ? 1 : 0;
    xSemaphoreGive(s_ui_lock);
    enqueue_render_skills(env);
}

void local_ui_get_offline_state(local_ui_offline_state_t *out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    if (!s_inited) return;
    xSemaphoreTake(s_ui_lock, portMAX_DELAY);
    skill_cache_status_t st = {0};
    skill_cache_get_status(&st);
    out->skills_version = s_loaded_version;
    out->group_count = s_group_count;
    out->total_items = s_total_items;
    out->current_group = s_cur_group;
    out->current_page = s_cur_page;
    out->current_group_pages = pages_for_group(s_cur_group);
    out->corrupted = st.corrupted;
    xSemaphoreGive(s_ui_lock);
}

static void show_notice_locked(const char *header, const char *title, const char *detail) {
    lv_obj_t *scr = lv_screen_active();
    lv_obj_clean(scr);
    lv_obj_set_style_bg_color(scr, lv_color_white(), 0);
    lv_obj_set_style_bg_opa(scr, LV_OPA_COVER, 0);

    lv_obj_t *hdr = lv_obj_create(scr);
    lv_obj_remove_style_all(hdr);
    lv_obj_set_size(hdr, UI_W, 32);
    lv_obj_set_pos(hdr, 0, 0);
    lv_obj_set_style_bg_color(hdr, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(hdr, LV_OPA_COVER, 0);

    make_label(hdr, header ? header : "RLCD-DECK 提示", 10, 7, 380, true);

    draw_hline(scr, 24, 110, UI_W - 48, 2);

    lv_obj_t *t = lv_label_create(scr);
    lv_obj_set_style_text_font(t, RLCD_UI_FONT, 0);
    lv_obj_set_style_text_color(t, lv_color_black(), 0);
    lv_obj_set_width(t, UI_W - 56);
    lv_obj_set_pos(t, 28, 62);
    lv_obj_set_height(t, 39);
    lv_label_set_long_mode(t, LV_LABEL_LONG_DOT);
    lv_label_set_text(t, title ? title : "");

    lv_obj_t *d = lv_label_create(scr);
    lv_obj_set_style_text_font(d, RLCD_UI_FONT, 0);
    lv_obj_set_style_text_color(d, lv_color_black(), 0);
    lv_obj_set_width(d, UI_W - 56);
    lv_obj_set_pos(d, 28, 134);
    lv_obj_set_style_text_line_space(d, 5, 0);
    lv_label_set_text(d, detail ? detail : "");

    lv_refr_now(s_disp);
    st7305_panel_wait_done();
}

void local_ui_show_notice(const char *header, const char *title, const char *detail) {
    if (!s_inited || !s_ui_queue) return;
    ui_cmd_t cmd;
    memset(&cmd, 0, sizeof(cmd));
    cmd.type = UI_CMD_SHOW_NOTICE;
    if (header) strlcpy(cmd.header, header, sizeof(cmd.header));
    if (title)  strlcpy(cmd.title, title, sizeof(cmd.title));
    if (detail) strlcpy(cmd.detail, detail, sizeof(cmd.detail));
    xQueueSend(s_ui_queue, &cmd, 0);
}

// ---------- M3b Monochrome LVGL 9.5 + BotEmotionLVGL (39 states + 10 fx + kawaii) Voice Overlay ----------

static void format_voice_hdr_left(const local_ui_voice_state_t *vs, char *out, size_t cap) {
    const char *expr = vs->muted ? "muted" : (vs->expression[0] ? vs->expression : vs->state);
    if (vs->title[0]) {
        snprintf(out, cap, "%s | %s", vs->title, expr);
    } else {
        snprintf(out, cap, "语音对话 | %s", expr);
    }
}

static void render_voice_chrome_locked(const local_ui_voice_state_t *vs) {
    if (!vs) return;

    lv_obj_t *scr = lv_screen_active();
    lv_obj_clean(scr);
    lv_obj_set_style_bg_color(scr, lv_color_white(), 0);
    lv_obj_set_style_bg_opa(scr, LV_OPA_COVER, 0);

    // 1. Top inverted status bar (y = 0..27, 28 px; never overlaps face viewport y = 28..223)
    lv_obj_t *hdr = lv_obj_create(scr);
    lv_obj_remove_style_all(hdr);
    lv_obj_set_size(hdr, UI_W, 28);
    lv_obj_set_pos(hdr, 0, 0);
    lv_obj_set_style_bg_color(hdr, lv_color_black(), 0);
    lv_obj_set_style_bg_opa(hdr, LV_OPA_COVER, 0);

    char hdr_left[96];
    format_voice_hdr_left(vs, hdr_left, sizeof(hdr_left));
    s_v_hdr_left = make_label(hdr, hdr_left, 8, 5, 256, true);

    const char *hdr_r = vs->muted ? "[已静音] 左键:返回" : "左/右键:挂断";
    s_v_hdr_right = make_label(hdr, hdr_r, 264, 5, 128, true);
    lv_obj_set_style_text_align(s_v_hdr_right, LV_TEXT_ALIGN_RIGHT, 0);

    // 2. Bottom 2-line CJK subtitle strip (y = 224..299, 76 px; exact boundary above face viewport)
    draw_hline(scr, 12, 225, UI_W - 24, 1);
    s_v_sub1 = make_label(scr, vs->line1[0] ? vs->line1 : "请说话，或短按左键/右键结束对话", 10, 234, UI_W - 20, false);
    s_v_sub2 = make_label(scr, vs->line2, 10, 266, UI_W - 20, false);

    lv_obj_set_style_text_align(s_v_sub1, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_align(s_v_sub2, LV_TEXT_ALIGN_CENTER, 0);

    // Flush LVGL into s_st7305_fb WITHOUT triggering SPI yet (eliminates mid-frame white flash!)
    s_suppress_lv_spi = true;
    lv_refr_now(s_disp);
    s_suppress_lv_spi = false;

    s_voice_chrome_cache = *vs;
    s_voice_chrome_valid = true;
}

static void update_voice_chrome_incremental_locked(const local_ui_voice_state_t *vs) {
    if (!vs) return;
    if (!s_voice_chrome_valid || !s_v_hdr_left || !s_v_hdr_right || !s_v_sub1 || !s_v_sub2) {
        render_voice_chrome_locked(vs);
        bot_emotion_invalidate_full();
        return;
    }

    char new_hl[96];
    char old_hl[96];
    format_voice_hdr_left(vs, new_hl, sizeof(new_hl));
    format_voice_hdr_left(&s_voice_chrome_cache, old_hl, sizeof(old_hl));
    if (strcmp(new_hl, old_hl) != 0) {
        lv_label_set_text(s_v_hdr_left, new_hl);
    }

    if (vs->muted != s_voice_chrome_cache.muted) {
        lv_label_set_text(s_v_hdr_right, vs->muted ? "[已静音] 左键:返回" : "左/右键:挂断");
    }

    const char *new_l1 = vs->line1[0] ? vs->line1 : "请说话，或短按左键/右键结束对话";
    const char *old_l1 = s_voice_chrome_cache.line1[0] ? s_voice_chrome_cache.line1 : "请说话，或短按左键/右键结束对话";
    if (strcmp(new_l1, old_l1) != 0) {
        lv_label_set_text(s_v_sub1, new_l1);
    }

    if (strcmp(vs->line2, s_voice_chrome_cache.line2) != 0) {
        lv_label_set_text(s_v_sub2, vs->line2);
    }

    // LVGL PARTIAL mode flushes ONLY the tiny changed header/subtitle labels into s_st7305_fb
    // without touching the 320x196 face viewport or invalidating BotEmotionLVGL!
    s_suppress_lv_spi = true;
    lv_refr_now(s_disp);
    s_suppress_lv_spi = false;

    s_voice_chrome_cache = *vs;
}

static void render_voice_frame_locked(uint32_t delta_us, bool force_chrome, bool force_full_pack) {
    if (force_chrome || !s_voice_chrome_valid || !s_v_hdr_left) {
        render_voice_chrome_locked(&s_voice_state);
        bot_emotion_invalidate_full();
        force_full_pack = true;
    }

    const bool changed = bot_emotion_step_and_pack(delta_us, s_st7305_fb, force_full_pack, NULL, NULL);
    if (changed || force_chrome || force_full_pack) {
        st7305_panel_wait_done();
        st7305_panel_submit_raw(s_st7305_fb, s_lv_seq++, 0);
    }
}

void local_ui_enter_voice(const local_ui_voice_state_t *initial) {
    if (!s_inited || !s_ui_queue) return;
    ui_cmd_t cmd;
    memset(&cmd, 0, sizeof(cmd));
    cmd.type = UI_CMD_ENTER_VOICE;
    if (initial) {
        cmd.voice = *initial;
    } else {
        strlcpy(cmd.voice.state, "waking", sizeof(cmd.voice.state));
        strlcpy(cmd.voice.expression, "listening", sizeof(cmd.voice.expression));
        strlcpy(cmd.voice.title, "唤醒中…", sizeof(cmd.voice.title));
        strlcpy(cmd.voice.line1, "正在连接语音服务，请稍候…", sizeof(cmd.voice.line1));
    }
    xQueueSend(s_ui_queue, &cmd, 0);
}

void local_ui_update_voice(const local_ui_voice_state_t *update) {
    if (!s_inited || !s_ui_queue || !update) return;
    ui_cmd_t cmd;
    memset(&cmd, 0, sizeof(cmd));
    cmd.type = UI_CMD_UPDATE_VOICE;
    cmd.voice = *update;
    xQueueSend(s_ui_queue, &cmd, 0);
}

void local_ui_set_voice_mic_level(uint8_t level_pct) {
    s_voice_live_mic_level = (level_pct > 100u) ? 100u : level_pct;
}

void local_ui_set_voice_spk_level(uint8_t level_pct) {
    s_voice_live_spk_level = (level_pct > 100u) ? 100u : level_pct;
}

void local_ui_exit_voice(void) {
    s_voice_active = false;
    if (!s_inited || !s_ui_queue) return;
    ui_cmd_t cmd;
    memset(&cmd, 0, sizeof(cmd));
    cmd.type = UI_CMD_EXIT_VOICE;
    xQueueSend(s_ui_queue, &cmd, 0);
}

bool local_ui_is_voice_active(void) {
    return s_voice_active;
}

uint32_t local_ui_get_stack_hwm(void) {
    return s_ui_task ? (uint32_t)uxTaskGetStackHighWaterMark(s_ui_task) : 0u;
}

void local_ui_erase_nvs_state(void) {
    nvs_handle_t h = 0;
    if (nvs_open(UI_NVS_NS, NVS_READWRITE, &h) == ESP_OK) {
        nvs_erase_all(h);
        nvs_commit(h);
        nvs_close(h);
    }
    if (s_inited && s_ui_lock) {
        xSemaphoreTake(s_ui_lock, portMAX_DELAY);
        s_cur_group = 0;
        s_cur_page = 0;
        xSemaphoreGive(s_ui_lock);
    }
}

// ---------- M0 ThorVG vector animation benchmark ----------

static int cmp_u32(const void *a, const void *b) {
    uint32_t va = *(const uint32_t *)a;
    uint32_t vb = *(const uint32_t *)b;
    return (va > vb) - (va < vb);
}

static inline uint8_t is_white_argb(uint32_t c) {
    const uint32_t r = (c >> 16) & 0xFFu;
    const uint32_t g = (c >> 8) & 0xFFu;
    const uint32_t b = c & 0xFFu;
    return (uint8_t)((r + (g << 1) + b) >= 512u);
}

static void pack_argb_viewport_to_st7305(const uint32_t *argb, int vw, int vh, uint8_t *fb15000) {
    (void)vh;
    for (int b = 15; b < 75; ++b) {
        const int y0 = 299 - (b * 4 + 0);
        const int y1 = y0 - 1;
        const int y2 = y0 - 2;
        const int y3 = y0 - 3;
        const uint32_t *r0 = argb + (size_t)y0 * (size_t)vw;
        const uint32_t *r1 = argb + (size_t)y1 * (size_t)vw;
        const uint32_t *r2 = argb + (size_t)y2 * (size_t)vw;
        const uint32_t *r3 = argb + (size_t)y3 * (size_t)vw;
        uint8_t *dst = fb15000 + b;
        for (int x = 0; x < vw; x += 2) {
            uint8_t byte = (uint8_t)(
                (is_white_argb(r0[x])     << 7) |
                (is_white_argb(r0[x + 1]) << 6) |
                (is_white_argb(r1[x])     << 5) |
                (is_white_argb(r1[x + 1]) << 4) |
                (is_white_argb(r2[x])     << 3) |
                (is_white_argb(r2[x + 1]) << 2) |
                (is_white_argb(r3[x])     << 1) |
                (is_white_argb(r3[x + 1]) << 0));
            *dst = byte;
            dst += 75;
        }
    }
}

esp_err_t local_ui_bench_thorvg_emotion(uint32_t duration_ms, local_ui_bench_result_t *out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out));
    if (local_ui_init() != ESP_OK) return ESP_FAIL;
    if (duration_ms < 1000) duration_ms = 1000;
    if (duration_ms > 10000) duration_ms = 10000;

    xSemaphoreTake(s_ui_lock, portMAX_DELAY);

    lv_obj_t *scr = lv_screen_active();
    lv_obj_clean(scr);
    lv_obj_set_style_bg_color(scr, lv_color_white(), 0);
    lv_obj_set_style_bg_opa(scr, LV_OPA_COVER, 0);
    draw_hline(scr, 12, 240, UI_W - 24, 2);
    lv_obj_t *sub = lv_label_create(scr);
    lv_obj_set_style_text_font(sub, RLCD_UI_FONT, 0);
    lv_obj_set_style_text_color(sub, lv_color_black(), 0);
    lv_obj_set_width(sub, UI_W - 24);
    lv_obj_set_pos(sub, 12, 246);
    lv_label_set_text(sub, "正在说话 · 语音表情全屏叠加测试\n第二行字幕：实时矢量动画帧率压测中");
    lv_refr_now(s_disp);
    st7305_panel_wait_done();

    const int vw = UI_W;
    const int vh = 240;
    const size_t canvas_bytes = (size_t)vw * (size_t)vh * sizeof(uint32_t);
    uint32_t *argb = heap_caps_aligned_alloc(64, canvas_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!argb) {
        xSemaphoreGive(s_ui_lock);
        return ESP_ERR_NO_MEM;
    }
    out->psram_canvas_bytes = (uint32_t)canvas_bytes;

    tvg_engine_init(TVG_ENGINE_SW, 0);
    Tvg_Canvas *canvas = tvg_swcanvas_create();
    if (!canvas || tvg_swcanvas_set_target(canvas, argb, (uint32_t)vw, (uint32_t)vw, (uint32_t)vh,
                                           TVG_COLORSPACE_ARGB8888) != TVG_RESULT_SUCCESS) {
        if (canvas) tvg_canvas_destroy(canvas);
        free(argb);
        xSemaphoreGive(s_ui_lock);
        return ESP_FAIL;
    }

    uint32_t render_samples[512];
    size_t sample_cnt = 0;
    uint64_t render_sum = 0, pack_sum = 0, spi_sum = 0;
    uint32_t max_render = 0;
    uint32_t frames = 0;

    st7305_panel_reset_stats();
    const int64_t t_start = esp_timer_get_time();
    const int64_t t_end = t_start + (int64_t)duration_ms * 1000LL;

    while (esp_timer_get_time() < t_end) {
        const float t = (float)(esp_timer_get_time() - t_start) * 1e-6f;
        const int64_t f0 = esp_timer_get_time();

        memset(argb, 0xFF, canvas_bytes);
        Tvg_Paint *scene = tvg_scene_new();

        const float cx = 200.0f + sinf(t * 2.1f) * 8.0f;
        const float cy = 122.0f + cosf(t * 3.4f) * 5.0f;
        const float rx = 104.0f + sinf(t * 4.0f) * 3.0f;
        const float ry = 82.0f - sinf(t * 4.0f) * 2.5f;

        Tvg_Paint *head = tvg_shape_new();
        tvg_shape_append_rect(head, cx - rx, cy - ry, rx * 2.0f, ry * 2.0f, 44.0f, 44.0f);
        tvg_shape_set_fill_color(head, 255, 255, 255, 255);
        tvg_shape_set_stroke_color(head, 0, 0, 0, 255);
        tvg_shape_set_stroke_width(head, 5.0f);
        tvg_scene_push(scene, head);

        const float blink = (fmodf(t, 2.2f) > 2.05f) ? 0.18f : 1.0f;
        const float gaze_x = sinf(t * 1.7f) * 6.0f;
        const float gaze_y = cosf(t * 1.3f) * 3.0f;
        for (int side = -1; side <= 1; side += 2) {
            const float ex = cx + (float)side * 42.0f + gaze_x;
            const float ey = cy - 12.0f + gaze_y;
            Tvg_Paint *eye = tvg_shape_new();
            tvg_shape_append_circle(eye, ex, ey, 18.0f, 22.0f * blink);
            tvg_shape_set_fill_color(eye, 0, 0, 0, 255);
            tvg_scene_push(scene, eye);

            if (blink > 0.5f) {
                Tvg_Paint *hl = tvg_shape_new();
                tvg_shape_append_circle(hl, ex - 5.0f, ey - 6.0f, 5.5f, 5.5f);
                tvg_shape_set_fill_color(hl, 255, 255, 255, 255);
                tvg_scene_push(scene, hl);
            }
        }

        const float open = 6.0f + fabsf(sinf(t * 11.0f)) * 18.0f;
        Tvg_Paint *mouth = tvg_shape_new();
        tvg_shape_move_to(mouth, cx - 24.0f, cy + 26.0f);
        tvg_shape_cubic_to(mouth, cx - 10.0f, cy + 26.0f + open, cx + 10.0f, cy + 26.0f + open, cx + 24.0f, cy + 26.0f);
        tvg_shape_close(mouth);
        tvg_shape_set_fill_color(mouth, 0, 0, 0, 255);
        tvg_scene_push(scene, mouth);

        tvg_canvas_push(canvas, scene);
        tvg_canvas_draw(canvas);
        tvg_canvas_sync(canvas);
        tvg_canvas_clear(canvas, true);

        const int64_t f1 = esp_timer_get_time();
        pack_argb_viewport_to_st7305(argb, vw, vh, s_st7305_fb);
        const int64_t f2 = esp_timer_get_time();

        st7305_panel_wait_done();
        st7305_panel_submit_raw(s_st7305_fb, s_lv_seq++, 99);
        const int64_t f3 = esp_timer_get_time();

        const uint32_t render_us = (uint32_t)(f1 - f0);
        render_sum += render_us;
        pack_sum += (uint32_t)(f2 - f1);
        spi_sum += (uint32_t)(f3 - f2);
        if (render_us > max_render) max_render = render_us;
        if (sample_cnt < 512) render_samples[sample_cnt++] = render_us;
        frames++;
        if ((frames & 7u) == 0u) vTaskDelay(1);
    }

    st7305_panel_wait_done();
    const int64_t elapsed_us = esp_timer_get_time() - t_start;
    out->internal_ram_free_after = (int32_t)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    out->internal_ram_largest_after = (int32_t)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    out->psram_free_after = (int32_t)heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);

    tvg_canvas_destroy(canvas);
    free(argb);
    xSemaphoreGive(s_ui_lock);

    if (sample_cnt > 0) {
        qsort(render_samples, sample_cnt, sizeof(uint32_t), cmp_u32);
        size_t p95_idx = (sample_cnt * 95 + 99) / 100;
        if (p95_idx > 0) p95_idx--;
        if (p95_idx >= sample_cnt) p95_idx = sample_cnt - 1;
        out->p95_render_us = render_samples[p95_idx];
    }

    out->frames_rendered = frames;
    out->elapsed_ms = (uint32_t)(elapsed_us / 1000);
    out->fps = (elapsed_us > 0) ? ((float)frames * 1e6f / (float)elapsed_us) : 0.0f;
    out->avg_render_us = (frames > 0) ? (uint32_t)(render_sum / frames) : 0;
    out->max_render_us = max_render;
    out->avg_pack_us = (frames > 0) ? (uint32_t)(pack_sum / frames) : 0;
    out->avg_spi_us = (frames > 0) ? (uint32_t)(spi_sum / frames) : 0;
    out->ok = (frames > 0);
    return out->ok ? ESP_OK : ESP_FAIL;
}

// ---------- M3b Full 39-state + 10-effect catalog audit, sustained FPS & snapshot ----------

esp_err_t local_ui_bench_m3b_emotion_catalog(bot_emotion_skin_t skin,
                                             bot_emotion_catalog_audit_t *out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    if (local_ui_init() != ESP_OK) return ESP_FAIL;
    xSemaphoreTake(s_ui_lock, portMAX_DELAY);
    esp_err_t err = bot_emotion_audit_catalog(skin, out);
    xSemaphoreGive(s_ui_lock);
    return err;
}

esp_err_t local_ui_bench_m3b_emotion_fps(bot_emotion_skin_t skin,
                                         uint32_t duration_ms,
                                         bot_emotion_perf_result_t *out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out));
    if (local_ui_init() != ESP_OK) return ESP_FAIL;
    if (bot_emotion_init() != ESP_OK) return ESP_FAIL;
    if (duration_ms < 2000u) duration_ms = 2000u;
    if (duration_ms > 60000u) duration_ms = 60000u;

    xSemaphoreTake(s_ui_lock, portMAX_DELAY);

    out->psram_canvas_bytes = (uint32_t)(BOT_EMOTION_VP_W * BOT_EMOTION_VP_H * sizeof(uint32_t));
    out->internal_ram_free_before = (int32_t)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    out->psram_free_before = (int32_t)heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);

    local_ui_voice_state_t vs;
    memset(&vs, 0, sizeof(vs));
    strlcpy(vs.state, "speaking", sizeof(vs.state));
    strlcpy(vs.expression, "celebrate", sizeof(vs.expression));
    strlcpy(vs.title, "M3b 表情帧率压测", sizeof(vs.title));
    strlcpy(vs.line1, "BotEmotionLVGL 39态+10特效 单色高对比度渲染", sizeof(vs.line1));
    strlcpy(vs.line2, "并发全双工 I2S 音频 · 目标 >= 25 FPS / 0 欠载", sizeof(vs.line2));
    render_voice_chrome_locked(&vs);

    const bot_emotion_skin_t saved_skin = bot_emotion_get_skin();
    bot_emotion_set_skin(skin);
    bot_emotion_invalidate_full();

    // Active continuous-motion showcase states + effects cycled every 1.6 s
    static const char *const kShowcaseStates[] = {
        "celebrate", "excited", "thinking", "orbit", "radar",
        "dictating", "playful", "bouncing", "loading", "happy"
    };
    static const char *const kShowcaseFx[] = {
        "sparkle", "hearts", "ripple", "shake", "shockwave",
        "hop", "fireworks", "spin-cut"
    };

    uint32_t render_samples[512];
    size_t sample_cnt = 0;
    uint64_t render_sum = 0, pack_sum = 0, spi_sum = 0;
    uint32_t max_render = 0;
    uint32_t total_frames = 0;
    uint32_t distinct_frames = 0;

    st7305_panel_reset_stats();
    bot_emotion_set_direct_state(kShowcaseStates[0], true);
    bot_emotion_play_effect(kShowcaseFx[0]);

    const int64_t t_start = esp_timer_get_time();
    const int64_t t_end = t_start + (int64_t)duration_ms * 1000LL;
    int64_t last_step_us = t_start;
    uint32_t last_phase_idx = 0;

    while (true) {
        const int64_t now_us = esp_timer_get_time();
        if (now_us >= t_end) break;

        const uint32_t elapsed_ms = (uint32_t)((now_us - t_start) / 1000LL);
        const uint32_t phase_idx = elapsed_ms / 1600u;
        if (phase_idx != last_phase_idx) {
            last_phase_idx = phase_idx;
            bot_emotion_set_direct_state(
                kShowcaseStates[phase_idx % (sizeof(kShowcaseStates) / sizeof(kShowcaseStates[0]))],
                false);
            bot_emotion_play_effect(
                kShowcaseFx[phase_idx % (sizeof(kShowcaseFx) / sizeof(kShowcaseFx[0]))]);
        }

        uint32_t dt_us = (now_us > last_step_us) ? (uint32_t)(now_us - last_step_us) : 16667u;
        if (dt_us < 8334u) dt_us = 8334u; // >= 1 engine 120Hz step so animation advances every frame
        if (dt_us > 100000u) dt_us = 100000u;
        last_step_us = now_us;

        uint32_t r_us = 0, p_us = 0;
        const bool changed = bot_emotion_step_and_pack(dt_us, s_st7305_fb, total_frames == 0, &r_us, &p_us);

        const int64_t s0 = esp_timer_get_time();
        st7305_panel_wait_done();
        st7305_panel_submit_raw(s_st7305_fb, s_lv_seq++, 98);
        const uint32_t s_us = (uint32_t)(esp_timer_get_time() - s0);

        total_frames++;
        if (changed) {
            distinct_frames++;
            const uint32_t win = elapsed_ms / 10000u;
            if (win < 8u) out->window_frames[win]++;
        }

        render_sum += r_us;
        pack_sum += p_us;
        spi_sum += s_us;
        if (r_us > max_render) max_render = r_us;
        if (sample_cnt < 512) render_samples[sample_cnt++] = r_us;

        // Yield cooperatively so IDLE / task_wdt / I2S audio tasks stay completely unstarved
        if ((total_frames & 7u) == 0u) vTaskDelay(1);
    }

    st7305_panel_wait_done();
    const int64_t elapsed_us = esp_timer_get_time() - t_start;
    bot_emotion_set_direct_state("idle", true);
    bot_emotion_set_skin(saved_skin);
    s_voice_chrome_valid = false;

    out->internal_ram_free_after = (int32_t)heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    out->internal_ram_largest_after = (int32_t)heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    out->psram_free_after = (int32_t)heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    xSemaphoreGive(s_ui_lock);

    if (sample_cnt > 0) {
        qsort(render_samples, sample_cnt, sizeof(uint32_t), cmp_u32);
        size_t p95_idx = (sample_cnt * 95 + 99) / 100;
        if (p95_idx > 0) p95_idx--;
        if (p95_idx >= sample_cnt) p95_idx = sample_cnt - 1;
        out->p95_render_us = render_samples[p95_idx];
    }

    out->duration_ms = (uint32_t)(elapsed_us / 1000LL);
    out->total_frames = total_frames;
    out->distinct_frames = distinct_frames;
    out->window_count = (duration_ms + 9999u) / 10000u;
    if (out->window_count > 8u) out->window_count = 8u;
    out->fps = (elapsed_us > 0) ? ((float)distinct_frames * 1e6f / (float)elapsed_us) : 0.0f;
    out->avg_render_us = (total_frames > 0) ? (uint32_t)(render_sum / total_frames) : 0;
    out->max_render_us = max_render;
    out->avg_pack_us = (total_frames > 0) ? (uint32_t)(pack_sum / total_frames) : 0;
    out->avg_spi_us = (total_frames > 0) ? (uint32_t)(spi_sum / total_frames) : 0;
    out->ok = (distinct_frames > 0);
    return out->ok ? ESP_OK : ESP_FAIL;
}

esp_err_t local_ui_render_m3b_snapshot(bot_emotion_skin_t skin,
                                       const char *state_name,
                                       const char *effect_name,
                                       uint32_t seek_ms,
                                       const char *title,
                                       const char *line1,
                                       const char *line2,
                                       uint8_t *out_fb15000) {
    if (!out_fb15000 || local_ui_init() != ESP_OK) return ESP_FAIL;
    xSemaphoreTake(s_ui_lock, portMAX_DELAY);

    local_ui_voice_state_t vs;
    memset(&vs, 0, sizeof(vs));
    strlcpy(vs.state, state_name ? state_name : "idle", sizeof(vs.state));
    strlcpy(vs.expression, state_name ? state_name : "idle", sizeof(vs.expression));
    strlcpy(vs.title, title ? title : "M3b 预览", sizeof(vs.title));
    if (line1) strlcpy(vs.line1, line1, sizeof(vs.line1));
    if (line2) strlcpy(vs.line2, line2, sizeof(vs.line2));
    render_voice_chrome_locked(&vs);

    esp_err_t err = bot_emotion_render_snapshot(skin, state_name, effect_name, seek_ms, s_st7305_fb);
    if (err == ESP_OK) {
        memcpy(out_fb15000, s_st7305_fb, ST7305_FB_BYTES);
        st7305_panel_wait_done();
        st7305_panel_submit_raw(s_st7305_fb, s_lv_seq++, 0);
        st7305_panel_wait_done();
    }
    s_voice_chrome_valid = false;
    xSemaphoreGive(s_ui_lock);
    return err;
}
