#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"
#include "bot_emotion.h"

#ifdef __cplusplus
extern "C" {
#endif

#define OFFLINE_ITEMS_PER_PAGE  6u

typedef struct {
    bool shtc3_valid;
    float temp_c;
    float humidity_pct;
    bool rtc_valid;
    char rtc_hhmm[8];
} local_ui_env_t;

typedef struct {
    uint32_t skills_version;
    uint32_t group_count;
    uint32_t total_items;
    uint32_t current_group;
    uint32_t current_page;
    uint32_t current_group_pages;
    bool corrupted;
} local_ui_offline_state_t;

typedef struct {
    char state[24];       // waking, listening, capturing, thinking, tool, speaking, cooldown, error, muted
    char expression[32];  // registered expression name (all 39 BotEmotionLVGL states + M3a aliases)
    char effect[24];      // optional one-shot effect (10 BotEmotionLVGL effects + aliases)
    uint32_t effect_seq;  // monotonic sequence number to trigger repeated effects
    char skin[20];        // "bot_emotion" (default) or "kawaii"
    char title[48];       // header title
    char line1[160];      // subtitle row 1
    char line2[160];      // subtitle row 2
    bool muted;
    uint8_t mic_level;    // 0..100
} local_ui_voice_state_t;

typedef struct {
    bool ok;
    uint32_t frames_rendered;
    uint32_t elapsed_ms;
    float fps;
    uint32_t avg_render_us;
    uint32_t p95_render_us;
    uint32_t max_render_us;
    uint32_t avg_pack_us;
    uint32_t avg_spi_us;
    uint32_t psram_canvas_bytes;
    int32_t internal_ram_free_after;
    int32_t internal_ram_largest_after;
    int32_t psram_free_after;
} local_ui_bench_result_t;

esp_err_t local_ui_init(void);

/**
 * Reloads committed skills JSON from LittleFS and restores last offline (group, page) from NVS.
 */
void local_ui_reload_skills(void);

/**
 * Renders the current offline Skill screen (or empty/corrupted state) to ST7305 via LVGL 9.5.
 */
void local_ui_render_offline_skills(const local_ui_env_t *env);

/**
 * Offline navigation helpers (persists active group/page to NVS and re-renders immediately).
 */
void local_ui_offline_next_page(const local_ui_env_t *env);
void local_ui_offline_next_group(const local_ui_env_t *env);
void local_ui_offline_toggle_view(const local_ui_env_t *env);
void local_ui_get_offline_state(local_ui_offline_state_t *out);

/**
 * M3a Voice Overlay (LVGL 9.5 monochrome face, status strip, 2-line CJK subtitles, mute badge).
 * While active, LVGL owns ST7305 exclusively and animates smoothly at 30+ FPS.
 */
void local_ui_enter_voice(const local_ui_voice_state_t *initial);
void local_ui_update_voice(const local_ui_voice_state_t *update);
void local_ui_set_voice_mic_level(uint8_t level_pct);
void local_ui_set_voice_spk_level(uint8_t level_pct);
void local_ui_exit_voice(void);
bool local_ui_is_voice_active(void);
uint32_t local_ui_get_stack_hwm(void);

/**
 * Renders a crisp full-screen monochrome notice banner (used for offline voice hint,
 * muted wake hint, 3s provisioning hint, 10s factory reset prompt, etc.).
 */
void local_ui_show_notice(const char *header, const char *title, const char *detail);

/**
 * Clears saved offline UI navigation state in NVS (called during factory reset).
 */
void local_ui_erase_nvs_state(void);

/**
 * M0 / M3a ThorVG vector animation benchmark.
 */
esp_err_t local_ui_bench_thorvg_emotion(uint32_t duration_ms, local_ui_bench_result_t *out);

/**
 * M3b Full 39-state + 10-effect catalog audit, sustained FPS benchmark, and snapshot capture.
 */
esp_err_t local_ui_bench_m3b_emotion_catalog(bot_emotion_skin_t skin,
                                             bot_emotion_catalog_audit_t *out);
esp_err_t local_ui_bench_m3b_emotion_fps(bot_emotion_skin_t skin,
                                         uint32_t duration_ms,
                                         bot_emotion_perf_result_t *out);
esp_err_t local_ui_render_m3b_snapshot(bot_emotion_skin_t skin,
                                       const char *state_name,
                                       const char *effect_name,
                                       uint32_t seek_ms,
                                       const char *title,
                                       const char *line1,
                                       const char *line2,
                                       uint8_t *out_fb15000);

#ifdef __cplusplus
}
#endif
