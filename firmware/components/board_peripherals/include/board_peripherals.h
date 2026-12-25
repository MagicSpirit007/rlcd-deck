#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "driver/i2c_master.h"
#include "esp_err.h"
#include "button_fsm.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    bool valid;
    float temperature_c;
    float raw_temperature_c;
    float humidity_pct;
} shtc3_reading_t;

typedef struct {
    bool valid;
    uint16_t year;
    uint8_t month;
    uint8_t day;
    uint8_t hour;
    uint8_t minute;
    uint8_t second;
} rtc_datetime_t;

typedef void (*board_button_cb_t)(btn_event_t evt, int64_t timestamp_ms, void *ctx);

esp_err_t board_peripherals_init(board_button_cb_t btn_cb, void *btn_ctx);
i2c_master_bus_handle_t board_get_i2c_bus(void);

void board_buttons_set_voice_mode(bool in_voice_mode);

void board_shtc3_set_temp_offset(float offset_c);
bool board_shtc3_read(shtc3_reading_t *out);

bool board_rtc_read(rtc_datetime_t *out);
bool board_rtc_set(const rtc_datetime_t *dt);

#ifdef __cplusplus
}
#endif
