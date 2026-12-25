#include "button_fsm.h"

#include <string.h>

static void emit(btn_event_t *out, int *count, int max_events, btn_event_t evt) {
    if (evt != BTN_EVT_NONE && out && *count < max_events) {
        out[(*count)++] = evt;
    }
}

void btn_fsm_init(btn_fsm_t *fsm) {
    memset(fsm, 0, sizeof(*fsm));
    fsm->state = BTN_STATE_IDLE;
}

int btn_fsm_tick(btn_fsm_t *fsm, int64_t now_ms, bool key_down, bool boot_down,
                 bool in_voice_mode, btn_event_t *out_events, int max_events) {
    int count = 0;

    // If voice mode entered while a work-mode boot click was pending, flush or drop it
    if (in_voice_mode && fsm->boot_click_pending) {
        fsm->boot_click_pending = false;
    }

    switch (fsm->state) {
        case BTN_STATE_IDLE:
            if (fsm->boot_click_pending && !boot_down && now_ms >= fsm->boot_click_deadline_ms) {
                fsm->boot_click_pending = false;
                emit(out_events, &count, max_events, BTN_EVT_BOOT_SHORT);
            }
            if (key_down && boot_down) {
                fsm->boot_click_pending = false;
                fsm->state = BTN_STATE_CHORD;
                fsm->chord_start_ms = now_ms;
                fsm->prov_hint_emitted = false;
                fsm->reset_hint_emitted = false;
                fsm->pending_factory_reset = false;
            } else if (key_down) {
                if (fsm->boot_click_pending) {
                    fsm->boot_click_pending = false;
                    emit(out_events, &count, max_events, BTN_EVT_BOOT_SHORT);
                }
                fsm->state = BTN_STATE_KEY_ONLY;
                fsm->press_start_ms = now_ms;
                fsm->long_committed = false;
            } else if (boot_down) {
                fsm->state = BTN_STATE_BOOT_ONLY;
                fsm->press_start_ms = now_ms;
                fsm->long_committed = false;
                fsm->is_second_boot_click = fsm->boot_click_pending && !in_voice_mode;
                fsm->boot_click_pending = false;
            }
            break;

        case BTN_STATE_KEY_ONLY:
            if (boot_down) {
                if (!fsm->long_committed) {
                    // Chord takes priority before single-key long commit
                    fsm->state = BTN_STATE_CHORD;
                    fsm->chord_start_ms = now_ms;
                    fsm->prov_hint_emitted = false;
                    fsm->reset_hint_emitted = false;
                    fsm->pending_factory_reset = false;
                } else {
                    // Long press already committed: never upgrade to chord
                    fsm->state = BTN_STATE_WAIT_RELEASE_ALL;
                }
                break;
            }
            if (!key_down) {
                if (!fsm->long_committed) {
                    emit(out_events, &count, max_events, BTN_EVT_KEY_SHORT);
                }
                fsm->state = BTN_STATE_IDLE;
            } else if (!fsm->long_committed && (now_ms - fsm->press_start_ms >= BTN_LONG_PRESS_MS)) {
                fsm->long_committed = true;
                emit(out_events, &count, max_events, BTN_EVT_KEY_LONG);
            }
            break;

        case BTN_STATE_BOOT_ONLY:
            if (key_down) {
                if (!fsm->long_committed) {
                    fsm->is_second_boot_click = false;
                    fsm->state = BTN_STATE_CHORD;
                    fsm->chord_start_ms = now_ms;
                    fsm->prov_hint_emitted = false;
                    fsm->reset_hint_emitted = false;
                    fsm->pending_factory_reset = false;
                } else {
                    fsm->state = BTN_STATE_WAIT_RELEASE_ALL;
                }
                break;
            }
            if (!boot_down) {
                if (!fsm->long_committed) {
                    if (in_voice_mode) {
                        emit(out_events, &count, max_events, BTN_EVT_BOOT_SHORT);
                    } else if (fsm->is_second_boot_click) {
                        emit(out_events, &count, max_events, BTN_EVT_BOOT_DOUBLE);
                    } else {
                        fsm->boot_click_pending = true;
                        fsm->boot_click_deadline_ms = now_ms + BTN_DOUBLE_CLICK_MS;
                    }
                }
                fsm->is_second_boot_click = false;
                fsm->state = BTN_STATE_IDLE;
            } else if (!fsm->long_committed && (now_ms - fsm->press_start_ms >= BTN_LONG_PRESS_MS)) {
                fsm->long_committed = true;
                fsm->is_second_boot_click = false;
                emit(out_events, &count, max_events, BTN_EVT_BOOT_LONG);
            }
            break;

        case BTN_STATE_CHORD: {
            const int64_t held_ms = now_ms - fsm->chord_start_ms;
            if (!key_down || !boot_down) {
                if (held_ms >= BTN_CHORD_RESET_MS) {
                    if (!key_down && !boot_down) {
                        // Both released on same tick: safe to execute immediately
                        emit(out_events, &count, max_events, BTN_EVT_CHORD_FACTORY_RESET_EXEC);
                        fsm->state = BTN_STATE_IDLE;
                    } else {
                        fsm->pending_factory_reset = true;
                        fsm->state = BTN_STATE_WAIT_RELEASE_ALL;
                    }
                } else if (held_ms >= BTN_CHORD_PROV_MS) {
                    emit(out_events, &count, max_events, BTN_EVT_CHORD_PROVISION);
                    fsm->state = (!key_down && !boot_down) ? BTN_STATE_IDLE : BTN_STATE_WAIT_RELEASE_ALL;
                } else {
                    fsm->state = (!key_down && !boot_down) ? BTN_STATE_IDLE : BTN_STATE_WAIT_RELEASE_ALL;
                }
            } else {
                if (!fsm->prov_hint_emitted && held_ms >= BTN_CHORD_PROV_MS) {
                    fsm->prov_hint_emitted = true;
                    emit(out_events, &count, max_events, BTN_EVT_CHORD_PROV_HINT);
                }
                if (!fsm->reset_hint_emitted && held_ms >= BTN_CHORD_RESET_MS) {
                    fsm->reset_hint_emitted = true;
                    emit(out_events, &count, max_events, BTN_EVT_CHORD_RESET_HINT);
                }
            }
            break;
        }

        case BTN_STATE_WAIT_RELEASE_ALL:
            if (!key_down && !boot_down) {
                if (fsm->pending_factory_reset) {
                    fsm->pending_factory_reset = false;
                    emit(out_events, &count, max_events, BTN_EVT_CHORD_FACTORY_RESET_EXEC);
                }
                fsm->state = BTN_STATE_IDLE;
            }
            break;
    }

    return count;
}

const char *btn_event_name(btn_event_t evt) {
    switch (evt) {
        case BTN_EVT_KEY_SHORT:                return "key_short";
        case BTN_EVT_KEY_LONG:                 return "key_long";
        case BTN_EVT_BOOT_SHORT:               return "boot_short";
        case BTN_EVT_BOOT_DOUBLE:              return "boot_double";
        case BTN_EVT_BOOT_LONG:                return "boot_long";
        case BTN_EVT_CHORD_PROV_HINT:          return "chord_prov_hint";
        case BTN_EVT_CHORD_RESET_HINT:         return "chord_reset_hint";
        case BTN_EVT_CHORD_PROVISION:          return "chord_provision";
        case BTN_EVT_CHORD_FACTORY_RESET_EXEC: return "chord_factory_reset_exec";
        default:                               return "none";
    }
}
