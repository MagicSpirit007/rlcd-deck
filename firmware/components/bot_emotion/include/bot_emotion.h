#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

// Face viewport inside 400x300 landscape ST7305 framebuffer.
// Aligned strictly to 4-row vertical ST7305 byte columns (b = 19..67 -> y = 28..223)
// and 2-pixel horizontal pairs (x = 40..359), leaving y = 0..27 for the status header
// and y = 224..299 for the 2-line CJK subtitles with zero boundary pixel overlap.
#define BOT_EMOTION_VP_X      40
#define BOT_EMOTION_VP_Y      28
#define BOT_EMOTION_VP_W      320
#define BOT_EMOTION_VP_H      196
#define BOT_EMOTION_STATE_CNT 39
#define BOT_EMOTION_FX_CNT    10

typedef enum {
    BOT_EMOTION_SKIN_BOT = 0,     // BotEmotionLVGL 39 states + 10 effects
    BOT_EMOTION_SKIN_KAWAII = 1,  // Optional monochrome kawaii face skin
} bot_emotion_skin_t;

typedef struct {
    char name[24];
    bool ok;
    uint32_t black_pixels;
    uint32_t white_inside_bbox;
    int16_t min_x;
    int16_t min_y;
    int16_t max_x;
    int16_t max_y;
    bool clipped;
    uint32_t render_us;
} bot_emotion_item_check_t;

typedef struct {
    bool ok;
    bot_emotion_skin_t skin;
    uint32_t states_checked;
    uint32_t states_passed;
    uint32_t states_clipped;
    uint32_t effects_checked;
    uint32_t effects_passed;
    uint32_t effects_clipped;
    uint32_t min_state_black_px;
    uint32_t min_effect_delta_px;
    char first_failed[32];
} bot_emotion_catalog_audit_t;

typedef struct {
    bool ok;
    uint32_t duration_ms;
    uint32_t total_frames;
    uint32_t distinct_frames;
    float fps;
    uint32_t window_count;
    uint32_t window_frames[8];
    uint32_t avg_render_us;
    uint32_t p95_render_us;
    uint32_t max_render_us;
    uint32_t avg_pack_us;
    uint32_t avg_spi_us;
    uint32_t psram_canvas_bytes;
    int32_t internal_ram_free_before;
    int32_t internal_ram_free_after;
    int32_t internal_ram_largest_after;
    int32_t psram_free_before;
    int32_t psram_free_after;
} bot_emotion_perf_result_t;

/**
 * Initializes persistent PSRAM ThorVG canvas (320x196 ARGB8888) and BotEmotionLVGL engine.
 * Safe to call multiple times (idempotent).
 */
esp_err_t bot_emotion_init(void);

/**
 * Selects active rendering skin ("bot_emotion" or "kawaii").
 */
void bot_emotion_set_skin(bot_emotion_skin_t skin);
bot_emotion_skin_t bot_emotion_parse_skin(const char *name);
bot_emotion_skin_t bot_emotion_get_skin(void);

/**
 * Applies voice controller phase + optional explicit expression + optional one-shot effect.
 * - Maps dsh-pet / voice states (waking, listening, capturing, thinking, tool, speaking, cooldown, error, muted)
 *   into BotEmotionLVGL's Resolved/Direct channels.
 * - Validates `expression` against all 39 states (+ M3a aliases); unknown falls back to "idle"/"neutral".
 * - Triggers `effect` (10 effects + aliases) whenever `effect_seq` advances or `force_effect` is true.
 */
void bot_emotion_apply_voice_state(const char *voice_state,
                                   const char *expression,
                                   const char *effect,
                                   uint32_t effect_seq,
                                   bool muted,
                                   uint8_t mic_level_pct);

/**
 * Updates live microphone and speaker audio levels (0..100) without re-triggering
 * state transitions (safe to call every animation frame).
 */
void bot_emotion_set_live_levels(uint8_t mic_level_pct, uint8_t spk_level_pct);

/**
 * Resets cached voice state tracking (call when entering a new voice session).
 */
void bot_emotion_reset_voice_state(void);

/**
 * Direct helpers for testing / catalog inspection.
 */
bool bot_emotion_set_direct_state(const char *name, bool reset_eyes);
bool bot_emotion_play_effect(const char *name);
const char *bot_emotion_get_state_name(int index);
const char *bot_emotion_get_effect_name(int index);

/**
 * Advances simulation by `delta_us`, rasterizes into the dirty-tracked 320x196 canvas,
 * and packs ONLY the dirty ST7305 byte columns into `fb15000` (y=28..223, x=40..359).
 * Returns true if any pixel changed relative to previous frame.
 */
bool bot_emotion_step_and_pack(uint32_t delta_us,
                               uint8_t *fb15000,
                               bool force_full_pack,
                               uint32_t *out_render_us,
                               uint32_t *out_pack_us);

/**
 * Resets dirty-rect tracking so next frame forces a full viewport clear & pack
 * (call when entering voice mode or after LVGL overwrites the screen).
 */
void bot_emotion_invalidate_full(void);

/**
 * Audits all 39 states and all 10 effects on the real 320x196 monochrome renderer:
 * checks contrast pixel count, bounding-box containment (no header/subtitle overlap),
 * and effect visual delta over idle.
 */
esp_err_t bot_emotion_audit_catalog(bot_emotion_skin_t skin,
                                    bot_emotion_catalog_audit_t *out);

/**
 * Renders a single named state (+ optional effect) at `seek_ms` directly into `fb15000`
 * for visual inspection / PC PNG capture.
 */
esp_err_t bot_emotion_render_snapshot(bot_emotion_skin_t skin,
                                      const char *state_name,
                                      const char *effect_name,
                                      uint32_t seek_ms,
                                      uint8_t *fb15000);

#ifdef __cplusplus
}
#endif
