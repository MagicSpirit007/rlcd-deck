#include "proto_v1.h"

#include <string.h>

uint16_t proto_crc16_ccitt_false(const uint8_t *data, size_t len) {
    uint16_t crc = 0xFFFFu;
    for (size_t i = 0; i < len; ++i) {
        crc ^= (uint16_t)((uint16_t)data[i] << 8);
        for (int b = 0; b < 8; ++b) {
            if (crc & 0x8000u) {
                crc = (uint16_t)((crc << 1) ^ 0x1021u);
            } else {
                crc = (uint16_t)(crc << 1);
            }
        }
    }
    return crc;
}

uint32_t proto_crc32_iso_hdlc(const uint8_t *data, size_t len) {
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; ++i) {
        crc ^= data[i];
        for (int b = 0; b < 8; ++b) {
            if (crc & 1u) {
                crc = (crc >> 1) ^ 0xEDB88320u;
            } else {
                crc >>= 1;
            }
        }
    }
    return crc ^ 0xFFFFFFFFu;
}

bool proto_validate_header(uint8_t ver, uint8_t channel, uint8_t flags, uint16_t len) {
    if (ver != PROTO_V1_VERSION) {
        return false;
    }
    switch (channel) {
        case PROTO_CH_DISPLAY_FRAME:
            if (flags == PROTO_DISPLAY_FLAG_RAW) {
                return len == PROTO_V1_ST7305_FRAME_LEN;
            }
            if (flags == PROTO_DISPLAY_FLAG_PACKBITS) {
                return len >= 1u && len < PROTO_V1_ST7305_FRAME_LEN;
            }
            return false;
        case PROTO_CH_AUDIO_UP:
        case PROTO_CH_AUDIO_DOWN:
            if (flags != PROTO_AUDIO_FLAG_OPUS && flags != PROTO_AUDIO_FLAG_PCM_S16LE) {
                return false;
            }
            return len >= 8u && len <= PROTO_V1_MAX_AUDIO_LEN;
        case PROTO_CH_INPUT_EVENT:
            return flags == 0u && len >= 2u && len <= PROTO_V1_MAX_INPUT_LEN;
        case PROTO_CH_CTRL_JSON:
            return flags == 0u && len >= 2u && len <= PROTO_V1_MAX_CTRL_LEN;
        case PROTO_CH_LOG_TEXT:
            return flags == 0u && len <= PROTO_V1_MAX_LOG_LEN;
        default:
            return false;
    }
}

size_t proto_encode_frame(uint8_t *out_buf, size_t out_cap,
                          uint8_t channel, uint8_t flags, uint16_t seq,
                          const uint8_t *payload, uint16_t len) {
    const size_t total = (size_t)len + PROTO_V1_OVERHEAD;
    if (!out_buf || out_cap < total) {
        return 0;
    }
    if (!proto_validate_header(PROTO_V1_VERSION, channel, flags, len)) {
        return 0;
    }
    out_buf[0] = PROTO_V1_MAGIC_0;
    out_buf[1] = PROTO_V1_MAGIC_1;
    out_buf[2] = PROTO_V1_VERSION;
    out_buf[3] = channel;
    out_buf[4] = flags;
    out_buf[5] = (uint8_t)(seq & 0xFFu);
    out_buf[6] = (uint8_t)((seq >> 8) & 0xFFu);
    out_buf[7] = (uint8_t)(len & 0xFFu);
    out_buf[8] = (uint8_t)((len >> 8) & 0xFFu);
    if (len > 0 && payload) {
        memcpy(out_buf + PROTO_V1_HEADER_SIZE, payload, len);
    }
    const uint16_t crc = proto_crc16_ccitt_false(out_buf + 2, (PROTO_V1_HEADER_SIZE - 2) + len);
    out_buf[PROTO_V1_HEADER_SIZE + len] = (uint8_t)(crc & 0xFFu);
    out_buf[PROTO_V1_HEADER_SIZE + len + 1] = (uint8_t)((crc >> 8) & 0xFFu);
    return total;
}

bool proto_packbits_decode(const uint8_t *in_buf, size_t in_len,
                           uint8_t *out_buf, size_t expected_out_len) {
    if (!in_buf || !out_buf) {
        return false;
    }
    size_t in_pos = 0;
    size_t out_pos = 0;
    while (in_pos < in_len) {
        const int8_t ctrl = (int8_t)in_buf[in_pos++];
        if (ctrl == -128) {
            continue;  // NOP
        }
        if (ctrl >= 0) {
            const size_t count = (size_t)ctrl + 1u;
            if (in_pos + count > in_len || out_pos + count > expected_out_len) {
                return false;
            }
            memcpy(out_buf + out_pos, in_buf + in_pos, count);
            in_pos += count;
            out_pos += count;
        } else {
            const size_t count = (size_t)(1 - (int)ctrl);
            if (in_pos >= in_len || out_pos + count > expected_out_len) {
                return false;
            }
            const uint8_t val = in_buf[in_pos++];
            memset(out_buf + out_pos, val, count);
            out_pos += count;
        }
    }
    return in_pos == in_len && out_pos == expected_out_len;
}

static void discard_prefix(proto_parser_t *p, size_t count) {
    if (count == 0) {
        return;
    }
    if (count >= p->len) {
        p->len = 0;
    } else {
        memmove(p->buf, p->buf + count, p->len - count);
        p->len -= count;
    }
}

static void parser_drain(proto_parser_t *p, int64_t now_ms) {
    while (p->len > 0) {
        size_t magic_idx = p->len;
        for (size_t i = 0; i + 1 < p->len; ++i) {
            if (p->buf[i] == PROTO_V1_MAGIC_0 && p->buf[i + 1] == PROTO_V1_MAGIC_1) {
                magic_idx = i;
                break;
            }
        }
        if (magic_idx == p->len) {
            const size_t keep = (p->buf[p->len - 1] == PROTO_V1_MAGIC_0) ? 1u : 0u;
            const size_t drop = p->len - keep;
            if (drop > 0) {
                p->stats.dropped_garbage_bytes += (uint32_t)drop;
                discard_prefix(p, drop);
            }
            p->candidate_started_ms = 0;
            break;
        }
        if (magic_idx > 0) {
            p->stats.dropped_garbage_bytes += (uint32_t)magic_idx;
            discard_prefix(p, magic_idx);
            p->candidate_started_ms = 0;
        }

        if (p->len < PROTO_V1_HEADER_SIZE) {
            if (p->candidate_started_ms == 0) {
                p->candidate_started_ms = now_ms;
            }
            break;
        }

        const uint8_t ver = p->buf[2];
        const uint8_t channel = p->buf[3];
        const uint8_t flags = p->buf[4];
        const uint16_t seq = (uint16_t)p->buf[5] | ((uint16_t)p->buf[6] << 8);
        const uint16_t payload_len = (uint16_t)p->buf[7] | ((uint16_t)p->buf[8] << 8);

        if (!proto_validate_header(ver, channel, flags, payload_len)) {
            p->stats.bad_headers++;
            discard_prefix(p, 1);
            p->candidate_started_ms = 0;
            continue;
        }

        const size_t total_len = PROTO_V1_OVERHEAD + (size_t)payload_len;
        if (total_len > p->cap) {
            p->stats.bad_headers++;
            discard_prefix(p, 1);
            p->candidate_started_ms = 0;
            continue;
        }
        if (p->len < total_len) {
            if (p->candidate_started_ms == 0) {
                p->candidate_started_ms = now_ms;
            }
            break;
        }

        const uint16_t expected_crc = (uint16_t)p->buf[PROTO_V1_HEADER_SIZE + payload_len] |
                                      ((uint16_t)p->buf[PROTO_V1_HEADER_SIZE + payload_len + 1] << 8);
        const uint16_t actual_crc = proto_crc16_ccitt_false(p->buf + 2, (PROTO_V1_HEADER_SIZE - 2) + payload_len);

        if (actual_crc != expected_crc) {
            p->stats.crc_errors++;
            discard_prefix(p, 1);
            p->candidate_started_ms = 0;
            continue;
        }

        const proto_frame_view_t view = {
            .ver = ver,
            .channel = channel,
            .flags = flags,
            .seq = seq,
            .len = payload_len,
            .payload = p->buf + PROTO_V1_HEADER_SIZE,
        };
        p->stats.frames_ok++;
        if (p->cb) {
            p->cb(&view, p->cb_ctx);
        }
        discard_prefix(p, total_len);
        p->candidate_started_ms = 0;
    }
}

void proto_parser_init(proto_parser_t *p, uint8_t *backing_buf, size_t backing_cap,
                       int64_t frame_timeout_ms, proto_frame_cb_t cb, void *cb_ctx) {
    memset(p, 0, sizeof(*p));
    p->buf = backing_buf;
    p->cap = backing_cap;
    p->frame_timeout_ms = frame_timeout_ms;
    p->cb = cb;
    p->cb_ctx = cb_ctx;
}

void proto_parser_reset(proto_parser_t *p) {
    p->len = 0;
    p->candidate_started_ms = 0;
}

void proto_parser_tick_timeout(proto_parser_t *p, int64_t now_ms) {
    if (p->len == 0 || p->candidate_started_ms == 0) {
        return;
    }
    if (now_ms - p->candidate_started_ms < p->frame_timeout_ms) {
        return;
    }
    p->stats.timeouts++;
    discard_prefix(p, 1);
    p->candidate_started_ms = 0;
    parser_drain(p, now_ms);
}

void proto_parser_feed(proto_parser_t *p, const uint8_t *data, size_t len, int64_t now_ms) {
    proto_parser_tick_timeout(p, now_ms);
    size_t off = 0;
    while (off < len) {
        size_t avail = p->cap - p->len;
        if (avail == 0) {
            // Buffer full without completing a valid frame: advance 1 byte and drain
            p->stats.dropped_garbage_bytes++;
            discard_prefix(p, 1);
            p->candidate_started_ms = 0;
            parser_drain(p, now_ms);
            avail = p->cap - p->len;
        }
        const size_t take = (len - off < avail) ? (len - off) : avail;
        memcpy(p->buf + p->len, data + off, take);
        p->len += take;
        off += take;
        parser_drain(p, now_ms);
    }
}
