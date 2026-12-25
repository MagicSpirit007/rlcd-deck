#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define ST7305_WIDTH_LANDSCAPE   400u
#define ST7305_HEIGHT_LANDSCAPE  300u
#define ST7305_WIDTH_PORTRAIT    300u
#define ST7305_HEIGHT_PORTRAIT   400u
#define ST7305_FB_BYTES          15000u

typedef struct {
    uint32_t frames_submitted;
    uint32_t frames_completed;
    uint32_t distinct_frames_completed;
    uint32_t frames_overwritten;
    uint32_t decode_errors;
    uint32_t last_spi_us;
    uint32_t max_spi_us;
    uint64_t total_spi_us;
} st7305_stats_t;

typedef void (*st7305_frame_done_cb_t)(uint16_t seq, uint32_t mode_id,
                                       uint32_t spi_us, const st7305_stats_t *stats,
                                       void *ctx);

/**
 * Exact bit-packing formulas from AGENTS.md §6.1 (no LUT, zero index aliasing).
 */
static inline void st7305_set_pixel_portrait(uint8_t *fb, uint16_t x, uint16_t y, bool is_white) {
    if (x >= ST7305_WIDTH_PORTRAIT || y >= ST7305_HEIGHT_PORTRAIT) return;
    const uint32_t idx = (uint32_t)(y >> 1) * 75u + (x >> 2);
    const uint8_t bit = (uint8_t)(7u - (((x & 3u) << 1) | (y & 1u)));
    if (is_white) fb[idx] |= (uint8_t)(1u << bit);
    else          fb[idx] &= (uint8_t)~(1u << bit);
}

static inline void st7305_set_pixel_landscape(uint8_t *fb, uint16_t x, uint16_t y, bool is_white) {
    if (x >= ST7305_WIDTH_LANDSCAPE || y >= ST7305_HEIGHT_LANDSCAPE) return;
    st7305_set_pixel_portrait(fb, (uint16_t)(299u - y), x, is_white);
}

esp_err_t st7305_panel_init(uint32_t spi_clock_hz, st7305_frame_done_cb_t done_cb, void *cb_ctx);

/**
 * Submit a 15,000-byte raw ST7305 frame (copied into staging buffer; overwrites any unstarted pending frame).
 */
bool st7305_panel_submit_raw(const uint8_t *frame15000, uint16_t seq, uint32_t mode_id);

/**
 * Decode a PackBits frame into staging buffer and submit it.
 * On decode error, leaves previous good staging frame intact and returns false.
 */
bool st7305_panel_submit_packbits(const uint8_t *packed, size_t packed_len, uint16_t seq, uint32_t mode_id);

/**
 * Discard any pending (not yet DMA-started) frame and wait for any in-flight SPI DMA transfer to finish.
 * Used during atomic mode transitions (DEVELOPMENT_PLAN.md §4.1).
 */
void st7305_panel_flush_and_wait_idle(void);

/**
 * Wait until all submitted (pending + in-flight) frames have finished SPI DMA without discarding them.
 */
void st7305_panel_wait_done(void);

void st7305_panel_get_stats(st7305_stats_t *out);
void st7305_panel_reset_stats(void);

/**
 * Draws the built-in M0 calibration pattern (identical to companion buildCalibrationPattern) and submits it.
 */
void st7305_panel_show_calibration_pattern(void);

#ifdef __cplusplus
}
#endif
