#include "skill_cache.h"
#include "proto_v1.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "cJSON.h"
#include "esp_littlefs.h"
#include "esp_log.h"
#include "esp_partition.h"

#define TAG "skill_cache"

#define LFS_MOUNT_PATH  "/lfs"
#define LFS_PART_LABEL  "storage"
#define PATH_SLOT_A     "/lfs/skills_a.json"
#define PATH_SLOT_B     "/lfs/skills_b.json"
#define PATH_META       "/lfs/skills.meta"
#define PATH_META_TMP   "/lfs/skills.meta.tmp"

static skill_cache_status_t s_status = {0};

static bool is_partition_blank_erased(const esp_partition_t *part) {
    uint8_t sample[256];
    if (esp_partition_read(part, 0, sample, sizeof(sample)) != ESP_OK) {
        return false;
    }
    for (size_t i = 0; i < sizeof(sample); ++i) {
        if (sample[i] != 0xFFu) return false;
    }
    return true;
}

static bool verify_slot_file(const char *path, uint32_t expected_crc32, size_t expected_len, char **out_buf) {
    FILE *f = fopen(path, "rb");
    if (!f) return false;
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    if (sz <= 0 || (size_t)sz > SKILL_CACHE_MAX_BYTES || (expected_len > 0 && (size_t)sz != expected_len)) {
        fclose(f);
        return false;
    }
    fseek(f, 0, SEEK_SET);
    char *buf = malloc((size_t)sz + 1u);
    if (!buf) {
        fclose(f);
        return false;
    }
    const size_t rd = fread(buf, 1, (size_t)sz, f);
    fclose(f);
    if (rd != (size_t)sz) {
        free(buf);
        return false;
    }
    buf[sz] = '\0';

    const uint32_t actual_crc = proto_crc32_iso_hdlc((const uint8_t *)buf, (size_t)sz);
    if (expected_crc32 != 0 && actual_crc != expected_crc32) {
        free(buf);
        return false;
    }

    cJSON *parsed = cJSON_ParseWithLength(buf, (size_t)sz);
    if (!parsed || !cJSON_IsObject(parsed)) {
        if (parsed) cJSON_Delete(parsed);
        free(buf);
        return false;
    }
    cJSON_Delete(parsed);

    if (out_buf) {
        *out_buf = buf;
    } else {
        free(buf);
    }
    return true;
}

static void refresh_fs_info(void) {
    if (!s_status.mounted) return;
    size_t total = 0, used = 0;
    if (esp_littlefs_info(LFS_PART_LABEL, &total, &used) == ESP_OK) {
        s_status.total_bytes = total;
        s_status.used_bytes = used;
    }
}

static void probe_committed_meta(void) {
    s_status.active_version = 0;
    s_status.active_crc32 = 0;
    s_status.active_bytes = 0;
    s_status.active_slot = 0;

    FILE *f = fopen(PATH_META, "rb");
    if (!f) return;
    char buf[256] = {0};
    size_t n = fread(buf, 1, sizeof(buf) - 1, f);
    fclose(f);
    if (n == 0) return;

    cJSON *meta = cJSON_ParseWithLength(buf, n);
    if (!meta) return;

    const cJSON *slot_it = cJSON_GetObjectItemCaseSensitive(meta, "slot");
    const cJSON *ver_it = cJSON_GetObjectItemCaseSensitive(meta, "version");
    const cJSON *crc_it = cJSON_GetObjectItemCaseSensitive(meta, "crc32");
    const cJSON *len_it = cJSON_GetObjectItemCaseSensitive(meta, "bytes");

    const char slot_ch = (cJSON_IsString(slot_it) && slot_it->valuestring[0]) ? slot_it->valuestring[0] : 0;
    const uint32_t ver = cJSON_IsNumber(ver_it) ? (uint32_t)ver_it->valuedouble : 0;
    const uint32_t crc = cJSON_IsNumber(crc_it) ? (uint32_t)crc_it->valuedouble : 0;
    const size_t len = cJSON_IsNumber(len_it) ? (size_t)len_it->valuedouble : 0;
    cJSON_Delete(meta);

    const char *path = (slot_ch == 'A') ? PATH_SLOT_A : (slot_ch == 'B') ? PATH_SLOT_B : NULL;
    if (path && verify_slot_file(path, crc, len, NULL)) {
        s_status.active_slot = slot_ch;
        s_status.active_version = ver;
        s_status.active_crc32 = crc;
        s_status.active_bytes = len;
    } else {
        // Fallback: try opposite slot if primary was damaged
        const char alt_ch = (slot_ch == 'A') ? 'B' : 'A';
        const char *alt_path = (alt_ch == 'A') ? PATH_SLOT_A : PATH_SLOT_B;
        if (verify_slot_file(alt_path, 0, 0, NULL)) {
            s_status.active_slot = alt_ch;
            ESP_LOGW(TAG, "Recovered fallback skill slot %c", alt_ch);
        }
    }
}

esp_err_t skill_cache_init(void) {
    memset(&s_status, 0, sizeof(s_status));

    const esp_partition_t *part = esp_partition_find_first(
        ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_LITTLEFS, LFS_PART_LABEL);
    if (!part) {
        ESP_LOGE(TAG, "LittleFS partition '%s' not found", LFS_PART_LABEL);
        s_status.corrupted = true;
        return ESP_ERR_NOT_FOUND;
    }

    // Never auto-format corrupted non-blank flash (DEVELOPMENT_PLAN.md §4.2)!
    // Only allow first-time format when flash superblock is completely erased (0xFF).
    const bool allow_initial_format = is_partition_blank_erased(part);

    esp_vfs_littlefs_conf_t conf = {
        .base_path = LFS_MOUNT_PATH,
        .partition_label = LFS_PART_LABEL,
        .format_if_mount_failed = allow_initial_format,
        .dont_mount = false,
    };
    esp_err_t err = esp_vfs_littlefs_register(&conf);
    if (err != ESP_OK) {
        ESP_LOGE(TAG, "LittleFS mount failed (auto_format=%d): %s", allow_initial_format, esp_err_to_name(err));
        s_status.mounted = false;
        s_status.corrupted = true;
        return err;
    }

    s_status.mounted = true;
    s_status.corrupted = false;
    unlink(PATH_META_TMP);  // discard any unfinished temp metadata from interrupted write
    probe_committed_meta();
    refresh_fs_info();
    ESP_LOGI(TAG, "LittleFS mounted: total=%u used=%u active_slot=%c ver=%u",
             (unsigned)s_status.total_bytes, (unsigned)s_status.used_bytes,
             s_status.active_slot ? s_status.active_slot : '-', (unsigned)s_status.active_version);
    return ESP_OK;
}

void skill_cache_get_status(skill_cache_status_t *out) {
    if (!out) return;
    refresh_fs_info();
    *out = s_status;
}

esp_err_t skill_cache_commit(uint32_t version, const uint8_t *json_bytes, size_t len, uint32_t expected_crc32) {
    if (!s_status.mounted) return ESP_ERR_INVALID_STATE;
    if (!json_bytes || len < 2 || len > SKILL_CACHE_MAX_BYTES) return ESP_ERR_INVALID_SIZE;

    const uint32_t actual_crc = proto_crc32_iso_hdlc(json_bytes, len);
    if (actual_crc != expected_crc32) {
        return ESP_ERR_INVALID_CRC;
    }
    // Idempotent shortcut if exact same version + CRC is already committed
    if (s_status.active_slot != 0 && s_status.active_version == version &&
        s_status.active_crc32 == actual_crc && s_status.active_bytes == len) {
        return ESP_OK;
    }

    // Validate JSON structure BEFORE touching flash
    cJSON *parsed = cJSON_ParseWithLength((const char *)json_bytes, len);
    if (!parsed || !cJSON_IsObject(parsed)) {
        if (parsed) cJSON_Delete(parsed);
        return ESP_ERR_INVALID_ARG;
    }
    cJSON_Delete(parsed);

    // Check free space headroom
    refresh_fs_info();
    if (s_status.total_bytes > 0 && (s_status.total_bytes - s_status.used_bytes) < (len + 8192u)) {
        return ESP_ERR_NO_MEM;
    }

    // Write into INACTIVE slot so active slot stays untouched on power loss
    const char next_slot = (s_status.active_slot == 'A') ? 'B' : 'A';
    const char *next_path = (next_slot == 'A') ? PATH_SLOT_A : PATH_SLOT_B;

    FILE *f = fopen(next_path, "wb");
    if (!f) return ESP_FAIL;
    const size_t wr = fwrite(json_bytes, 1, len, f);
    fflush(f);
    fsync(fileno(f));
    fclose(f);
    if (wr != len) {
        return ESP_FAIL;
    }

    // Read-back verification BEFORE switching metadata pointer
    if (!verify_slot_file(next_path, actual_crc, len, NULL)) {
        ESP_LOGE(TAG, "Read-back verification failed for slot %c", next_slot);
        return ESP_ERR_INVALID_CRC;
    }

    // Write new metadata to temp file, fsync, then atomic rename over skills.meta
    char meta_json[160];
    int mlen = snprintf(meta_json, sizeof(meta_json),
                        "{\"slot\":\"%c\",\"version\":%u,\"crc32\":%u,\"bytes\":%u}",
                        next_slot, (unsigned)version, (unsigned)actual_crc, (unsigned)len);
    FILE *mf = fopen(PATH_META_TMP, "wb");
    if (!mf) return ESP_FAIL;
    const size_t mwr = fwrite(meta_json, 1, (size_t)mlen, mf);
    fflush(mf);
    fsync(fileno(mf));
    fclose(mf);
    if (mwr != (size_t)mlen) {
        unlink(PATH_META_TMP);
        return ESP_FAIL;
    }
    if (rename(PATH_META_TMP, PATH_META) != 0) {
        unlink(PATH_META_TMP);
        return ESP_FAIL;
    }

    s_status.active_slot = next_slot;
    s_status.active_version = version;
    s_status.active_crc32 = actual_crc;
    s_status.active_bytes = len;
    refresh_fs_info();
    return ESP_OK;
}

char *skill_cache_load_active(size_t *out_len) {
    if (out_len) *out_len = 0;
    if (!s_status.mounted || s_status.active_slot == 0) return NULL;
    const char *path = (s_status.active_slot == 'A') ? PATH_SLOT_A : PATH_SLOT_B;
    char *buf = NULL;
    if (!verify_slot_file(path, s_status.active_crc32, s_status.active_bytes, &buf)) {
        return NULL;
    }
    if (out_len) *out_len = s_status.active_bytes;
    return buf;
}

esp_err_t skill_cache_erase_all(void) {
    if (!s_status.mounted) return ESP_ERR_INVALID_STATE;
    unlink(PATH_SLOT_A);
    unlink(PATH_SLOT_B);
    unlink(PATH_META);
    unlink(PATH_META_TMP);
    s_status.active_slot = 0;
    s_status.active_version = 0;
    s_status.active_crc32 = 0;
    s_status.active_bytes = 0;
    refresh_fs_info();
    return ESP_OK;
}
