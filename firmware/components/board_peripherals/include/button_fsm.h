#pragma once

#include <stdbool.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define BTN_LONG_PRESS_MS     800
#define BTN_DOUBLE_CLICK_MS   300
#define BTN_CHORD_PROV_MS     3000
#define BTN_CHORD_RESET_MS    10000

typedef enum {
    BTN_EVT_NONE = 0,
    BTN_EVT_KEY_SHORT,
    BTN_EVT_KEY_LONG,
    BTN_EVT_BOOT_SHORT,
    BTN_EVT_BOOT_DOUBLE,
    BTN_EVT_BOOT_LONG,
    BTN_EVT_CHORD_PROV_HINT,
    BTN_EVT_CHORD_RESET_HINT,
    BTN_EVT_CHORD_PROVISION,
    BTN_EVT_CHORD_FACTORY_RESET_EXEC,
} btn_event_t;

typedef enum {
    BTN_STATE_IDLE = 0,
    BTN_STATE_KEY_ONLY,
    BTN_STATE_BOOT_ONLY,
    BTN_STATE_CHORD,
    BTN_STATE_WAIT_RELEASE_ALL,
} btn_state_t;

typedef struct {
    btn_state_t state;
    int64_t press_start_ms;
    int64_t chord_start_ms;
    bool long_committed;
    bool is_second_boot_click;
    bool boot_click_pending;
    int64_t boot_click_deadline_ms;
    bool prov_hint_emitted;
    bool reset_hint_emitted;
    bool pending_factory_reset;
} btn_fsm_t;

void btn_fsm_init(btn_fsm_t *fsm);

/**
 * Advances the dual-key gesture FSM using debounced key states.
 * Writes up to `max_events` emitted events into `out_events` and returns the count.
 */
int btn_fsm_tick(btn_fsm_t *fsm, int64_t now_ms, bool key_down, bool boot_down,
                 bool in_voice_mode, btn_event_t *out_events, int max_events);

const char *btn_event_name(btn_event_t evt);

#ifdef __cplusplus
}
#endif
