#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define SKILL_CACHE_MAX_BYTES  (60u * 1024u)

typedef struct {
    bool mounted;
    bool corrupted;
    size_t total_bytes;
    size_t used_bytes;
    uint32_t active_version;
    uint32_t active_crc32;
    size_t active_bytes;
    char active_slot;  // 'A', 'B', or 0 if none
} skill_cache_status_t;

esp_err_t skill_cache_init(void);
void skill_cache_get_status(skill_cache_status_t *out);

/**
 * Atomically writes and verifies a new skills JSON payload into the inactive slot,
 * reads it back and verifies length + CRC-32/ISO-HDLC + valid JSON, then commits metadata.
 * Preserves the previous good slot on ANY error.
 */
esp_err_t skill_cache_commit(uint32_t version, const uint8_t *json_bytes, size_t len, uint32_t expected_crc32);

/**
 * Loads the currently committed valid skills JSON payload (caller must free returned buffer).
 */
char *skill_cache_load_active(size_t *out_len);

/**
 * Factory reset helper: removes all skill cache files & metadata without formatting unrelated partitions.
 */
esp_err_t skill_cache_erase_all(void);

#ifdef __cplusplus
}
#endif
