#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define PROTO_V1_MAGIC_0           0xAAu
#define PROTO_V1_MAGIC_1           0x55u
#define PROTO_V1_VERSION           1u
#define PROTO_V1_HEADER_SIZE       9u
#define PROTO_V1_CRC_SIZE          2u
#define PROTO_V1_OVERHEAD          (PROTO_V1_HEADER_SIZE + PROTO_V1_CRC_SIZE)

#define PROTO_V1_ST7305_FRAME_LEN  15000u
#define PROTO_V1_MAX_AUDIO_LEN     2048u
#define PROTO_V1_MAX_INPUT_LEN     512u
#define PROTO_V1_MAX_CTRL_LEN      4096u
#define PROTO_V1_MAX_LOG_LEN       512u
#define PROTO_V1_MAX_FRAME_SIZE    (PROTO_V1_OVERHEAD + PROTO_V1_ST7305_FRAME_LEN)

typedef enum {
    PROTO_CH_DISPLAY_FRAME = 0x01,
    PROTO_CH_AUDIO_UP      = 0x02,
    PROTO_CH_AUDIO_DOWN    = 0x03,
    PROTO_CH_INPUT_EVENT   = 0x04,
    PROTO_CH_CTRL_JSON     = 0x05,
    PROTO_CH_LOG_TEXT      = 0x06,
} proto_channel_t;

#define PROTO_DISPLAY_FLAG_RAW       0x00u
#define PROTO_DISPLAY_FLAG_PACKBITS  0x01u

#define PROTO_AUDIO_FLAG_OPUS        0x00u
#define PROTO_AUDIO_FLAG_PCM_S16LE   0x01u

typedef struct {
    uint8_t ver;
    uint8_t channel;
    uint8_t flags;
    uint16_t seq;
    uint16_t len;
    const uint8_t *payload;
} proto_frame_view_t;

typedef struct {
    uint32_t frames_ok;
    uint32_t bad_headers;
    uint32_t crc_errors;
    uint32_t timeouts;
    uint32_t dropped_garbage_bytes;
} proto_parser_stats_t;

typedef void (*proto_frame_cb_t)(const proto_frame_view_t *frame, void *ctx);

typedef struct {
    uint8_t *buf;
    size_t cap;
    size_t len;
    int64_t candidate_started_ms;
    int64_t frame_timeout_ms;
    proto_parser_stats_t stats;
    proto_frame_cb_t cb;
    void *cb_ctx;
} proto_parser_t;

uint16_t proto_crc16_ccitt_false(const uint8_t *data, size_t len);
uint32_t proto_crc32_iso_hdlc(const uint8_t *data, size_t len);

bool proto_validate_header(uint8_t ver, uint8_t channel, uint8_t flags, uint16_t len);

/**
 * Encodes a complete Protocol v1 frame into `out_buf` (must hold at least `len + 11` bytes).
 * Returns total encoded length, or 0 on invalid header or insufficient output capacity.
 */
size_t proto_encode_frame(uint8_t *out_buf, size_t out_cap,
                          uint8_t channel, uint8_t flags, uint16_t seq,
                          const uint8_t *payload, uint16_t len);

/**
 * Strict PackBits decoder matching DEVELOPMENT_PLAN.md §4.1.
 * Returns true iff entire input is consumed and exactly `expected_out_len` bytes are written.
 */
bool proto_packbits_decode(const uint8_t *in_buf, size_t in_len,
                           uint8_t *out_buf, size_t expected_out_len);

void proto_parser_init(proto_parser_t *p, uint8_t *backing_buf, size_t backing_cap,
                       int64_t frame_timeout_ms, proto_frame_cb_t cb, void *cb_ctx);
void proto_parser_reset(proto_parser_t *p);
void proto_parser_tick_timeout(proto_parser_t *p, int64_t now_ms);
void proto_parser_feed(proto_parser_t *p, const uint8_t *data, size_t len, int64_t now_ms);

#ifdef __cplusplus
}
#endif
