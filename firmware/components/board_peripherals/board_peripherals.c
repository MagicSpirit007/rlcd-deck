#include "board_peripherals.h"

#include <string.h>
#include "driver/gpio.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"

#define TAG "board_periph"

#define BOARD_I2C_PORT      I2C_NUM_0
#define BOARD_I2C_SDA       GPIO_NUM_13
#define BOARD_I2C_SCL       GPIO_NUM_14

#define BOARD_KEY_GPIO      GPIO_NUM_18
#define BOARD_BOOT_GPIO     GPIO_NUM_0
#define BOARD_RTC_INT_GPIO  GPIO_NUM_15

#define SHTC3_ADDR          0x70
#define PCF85063_ADDR       0x51

#define BTN_POLL_MS         10
#define BTN_DEBOUNCE_TICKS  3  // 30 ms debounce (KEY has no hardware RC filter)

static i2c_master_bus_handle_t s_i2c_bus = NULL;
static i2c_master_dev_handle_t s_shtc3_dev = NULL;
static i2c_master_dev_handle_t s_rtc_dev = NULL;

static float s_shtc3_temp_offset_c = 0.0f;  // M0 raw measurement baseline; user-configurable

static board_button_cb_t s_btn_cb = NULL;
static void *s_btn_ctx = NULL;
static volatile bool s_voice_mode = false;

static uint8_t shtc3_crc8(const uint8_t *data, size_t len) {
    uint8_t crc = 0xFFu;
    for (size_t i = 0; i < len; ++i) {
        crc ^= data[i];
        for (int b = 0; b < 8; ++b) {
            crc = (crc & 0x80u) ? (uint8_t)((crc << 1) ^ 0x31u) : (uint8_t)(crc << 1);
        }
    }
    return crc;
}

static uint8_t bcd_to_dec(uint8_t bcd) {
    return (uint8_t)(((bcd >> 4) * 10u) + (bcd & 0x0Fu));
}

static uint8_t dec_to_bcd(uint8_t dec) {
    return (uint8_t)(((dec / 10u) << 4) | (dec % 10u));
}

static void button_poll_task(void *arg) {
    (void)arg;
    btn_fsm_t fsm;
    btn_fsm_init(&fsm);

    bool key_stable = false;
    bool boot_stable = false;
    int key_cnt = 0;
    int boot_cnt = 0;

    while (true) {
        const bool key_raw = (gpio_get_level(BOARD_KEY_GPIO) == 0);
        const bool boot_raw = (gpio_get_level(BOARD_BOOT_GPIO) == 0);

        if (key_raw != key_stable) {
            if (++key_cnt >= BTN_DEBOUNCE_TICKS) {
                key_stable = key_raw;
                key_cnt = 0;
            }
        } else {
            key_cnt = 0;
        }

        if (boot_raw != boot_stable) {
            if (++boot_cnt >= BTN_DEBOUNCE_TICKS) {
                boot_stable = boot_raw;
                boot_cnt = 0;
            }
        } else {
            boot_cnt = 0;
        }

        const int64_t now_ms = esp_timer_get_time() / 1000;
        btn_event_t events[4];
        const int n = btn_fsm_tick(&fsm, now_ms, key_stable, boot_stable,
                                   s_voice_mode, events, 4);
        for (int i = 0; i < n; ++i) {
            if (s_btn_cb) {
                s_btn_cb(events[i], now_ms, s_btn_ctx);
            }
        }
        vTaskDelay(pdMS_TO_TICKS(BTN_POLL_MS));
    }
}

esp_err_t board_peripherals_init(board_button_cb_t btn_cb, void *btn_ctx) {
    s_btn_cb = btn_cb;
    s_btn_ctx = btn_ctx;

    // 1. Shared I2C master bus (SDA=13, SCL=14)
    i2c_master_bus_config_t bus_cfg = {
        .i2c_port = BOARD_I2C_PORT,
        .sda_io_num = BOARD_I2C_SDA,
        .scl_io_num = BOARD_I2C_SCL,
        .clk_source = I2C_CLK_SRC_DEFAULT,
        .glitch_ignore_cnt = 7,
        .intr_priority = 0,
        .trans_queue_depth = 0,
        .flags = { .enable_internal_pullup = true },
    };
    ESP_ERROR_CHECK(i2c_new_master_bus(&bus_cfg, &s_i2c_bus));

    // Probe SHTC3 (0x70)
    if (i2c_master_probe(s_i2c_bus, SHTC3_ADDR, 100) == ESP_OK) {
        i2c_device_config_t dev_cfg = {
            .dev_addr_length = I2C_ADDR_BIT_LEN_7,
            .device_address = SHTC3_ADDR,
            .scl_speed_hz = 100000,
        };
        if (i2c_master_bus_add_device(s_i2c_bus, &dev_cfg, &s_shtc3_dev) == ESP_OK) {
            const uint8_t sleep_cmd[] = {0xB0, 0x98};
            i2c_master_transmit(s_shtc3_dev, sleep_cmd, sizeof(sleep_cmd), 100);
            ESP_LOGI(TAG, "SHTC3 detected at 0x70");
        }
    } else {
        ESP_LOGW(TAG, "SHTC3 not found at 0x70");
    }

    // Probe PCF85063 (0x51)
    if (i2c_master_probe(s_i2c_bus, PCF85063_ADDR, 100) == ESP_OK) {
        i2c_device_config_t dev_cfg = {
            .dev_addr_length = I2C_ADDR_BIT_LEN_7,
            .device_address = PCF85063_ADDR,
            .scl_speed_hz = 100000,
        };
        if (i2c_master_bus_add_device(s_i2c_bus, &dev_cfg, &s_rtc_dev) == ESP_OK) {
            ESP_LOGI(TAG, "PCF85063 detected at 0x51");
        }
    } else {
        ESP_LOGW(TAG, "PCF85063 not found at 0x51");
    }

    // RTC_INT (GPIO15) open-drain active-low needs internal pullup (AGENTS.md §4.1)
    gpio_config_t rtc_int_cfg = {
        .pin_bit_mask = (1ULL << BOARD_RTC_INT_GPIO),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    gpio_config(&rtc_int_cfg);

    // 2. Dual buttons (KEY=GPIO18, BOOT=GPIO0, active low)
    gpio_config_t btn_cfg = {
        .pin_bit_mask = (1ULL << BOARD_KEY_GPIO) | (1ULL << BOARD_BOOT_GPIO),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_ENABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&btn_cfg));

    BaseType_t ok = xTaskCreatePinnedToCore(button_poll_task, "btn_fsm", 3072, NULL, 6, NULL, 0);
    return (ok == pdPASS) ? ESP_OK : ESP_ERR_NO_MEM;
}

i2c_master_bus_handle_t board_get_i2c_bus(void) {
    return s_i2c_bus;
}

void board_buttons_set_voice_mode(bool in_voice_mode) {
    s_voice_mode = in_voice_mode;
}

void board_shtc3_set_temp_offset(float offset_c) {
    s_shtc3_temp_offset_c = offset_c;
}

bool board_shtc3_read(shtc3_reading_t *out) {
    if (!out) return false;
    memset(out, 0, sizeof(*out));
    if (!s_shtc3_dev) return false;

    const uint8_t wake[] = {0x35, 0x17};
    const uint8_t meas[] = {0x78, 0x66};  // Normal mode, T first, clock stretching disabled
    const uint8_t sleep[] = {0xB0, 0x98};
    uint8_t buf[6] = {0};

    if (i2c_master_transmit(s_shtc3_dev, wake, sizeof(wake), 100) != ESP_OK) {
        return false;
    }
    vTaskDelay(pdMS_TO_TICKS(2));

    bool ok = false;
    if (i2c_master_transmit(s_shtc3_dev, meas, sizeof(meas), 100) == ESP_OK) {
        vTaskDelay(pdMS_TO_TICKS(20));
        if (i2c_master_receive(s_shtc3_dev, buf, sizeof(buf), 100) == ESP_OK) {
            if (shtc3_crc8(buf, 2) == buf[2] && shtc3_crc8(buf + 3, 2) == buf[5]) {
                const uint16_t raw_t = (uint16_t)(((uint16_t)buf[0] << 8) | buf[1]);
                const uint16_t raw_h = (uint16_t)(((uint16_t)buf[3] << 8) | buf[4]);
                const float raw_tc = -45.0f + 175.0f * ((float)raw_t / 65536.0f);
                const float rh = 100.0f * ((float)raw_h / 65536.0f);
                if (raw_tc >= -40.0f && raw_tc <= 125.0f && rh >= 0.0f && rh <= 100.0f) {
                    out->valid = true;
                    out->raw_temperature_c = raw_tc;
                    out->temperature_c = raw_tc + s_shtc3_temp_offset_c;
                    out->humidity_pct = rh;
                    ok = true;
                }
            }
        }
    }
    // Always attempt sleep on EVERY exit path after wake (fixes Waveshare bug!)
    i2c_master_transmit(s_shtc3_dev, sleep, sizeof(sleep), 100);
    return ok;
}

bool board_rtc_read(rtc_datetime_t *out) {
    if (!out) return false;
    memset(out, 0, sizeof(*out));
    if (!s_rtc_dev) return false;

    const uint8_t reg = 0x04;  // Seconds .. Years (7 bytes)
    uint8_t raw[7] = {0};
    if (i2c_master_transmit_receive(s_rtc_dev, &reg, 1, raw, sizeof(raw), 100) != ESP_OK) {
        return false;
    }
    if (raw[0] & 0x80u) {
        // OS (Oscillator Stop) bit set: clock integrity not guaranteed
        return false;
    }
    out->valid = true;
    out->second = bcd_to_dec(raw[0] & 0x7Fu);
    out->minute = bcd_to_dec(raw[1] & 0x7Fu);
    out->hour = bcd_to_dec(raw[2] & 0x3Fu);
    out->day = bcd_to_dec(raw[3] & 0x3Fu);
    out->month = bcd_to_dec(raw[5] & 0x1Fu);
    out->year = (uint16_t)(2000u + bcd_to_dec(raw[6]));
    return true;
}

bool board_rtc_set(const rtc_datetime_t *dt) {
    if (!dt || !s_rtc_dev || dt->year < 2000 || dt->year > 2099) return false;
    uint8_t buf[8] = {
        0x04,
        (uint8_t)(dec_to_bcd(dt->second) & 0x7Fu),  // clears OS bit
        dec_to_bcd(dt->minute),
        dec_to_bcd(dt->hour),
        dec_to_bcd(dt->day),
        0x00,
        dec_to_bcd(dt->month),
        dec_to_bcd((uint8_t)(dt->year - 2000u)),
    };
    return i2c_master_transmit(s_rtc_dev, buf, sizeof(buf), 100) == ESP_OK;
}
