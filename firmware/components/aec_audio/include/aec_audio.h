#pragma once

#include <stdbool.h>
#include <stdint.h>
#include "esp_err.h"

#ifdef __cplusplus
extern "C" {
#endif

#define AEC_AUDIO_SAMPLE_RATE  16000u
#define AEC_AUDIO_TDM_SLOTS    4u
#define AEC_AUDIO_FRAME_SAMPLES 320u  // 20 ms @ 16 kHz mono

#define AEC_AUDIO_FLAG_OPUS    0x00u
#define AEC_AUDIO_FLAG_PCM     0x01u

typedef struct {
    bool ok;
    uint32_t sample_rate;
    uint32_t mclk_multiple;
    float volume_db;
    float mic_gain_db;
    float ref_gain_db;
    float silence_rms[4];
    int16_t silence_peak[4];
    float play_rms[4];
    int16_t play_peak[4];
    uint32_t play_clip_count[4];
    float max_corr[4];
    int best_lag[4];
    int detected_ref_slot;
    bool ref_tracks_playback;
    uint32_t tx_underruns;
    uint32_t rx_overruns;
} aec_slot_probe_result_t;

typedef struct {
    bool ok;
    char format[8];          // "MR" or "MMR"
    int mic1_slot;
    int mic2_slot;
    int ref_slot;
    bool tx_muted;
    int nlp_level;           // 0=NORMAL, 1=AGGR, 2=VERYAGGR
    int feed_chunksize;
    int fetch_chunksize;
    int32_t internal_ram_delta;
    int32_t psram_delta;
    float mic1_rms;
    float mic2_rms;
    float ref_rms;
    int16_t ref_peak;
    float afe_out_rms;
    int16_t afe_out_peak;
    float erle_db;           // 20 * log10(mic1_rms / afe_out_rms) in steady-state
    uint32_t afe_chunks;
    uint32_t avg_afe_us;
    uint32_t max_afe_us;
    uint32_t tx_underruns;
    uint32_t rx_overruns;
} aec_bench_result_t;

typedef struct {
    bool ok;
    int frames_tested;
    int avg_encoded_bytes;
    int max_encoded_bytes;
    uint32_t avg_enc_us;
    uint32_t max_enc_us;
    uint32_t avg_dec_us;
    uint32_t max_dec_us;
    int32_t enc_internal_delta;
    int32_t enc_psram_delta;
    int32_t dec_internal_delta;
    int32_t dec_psram_delta;
} opus_smoke_result_t;

typedef struct {
    void (*on_audio_up)(uint8_t flags, uint32_t stream_id, uint32_t sample_offset,
                        const uint8_t *data, uint16_t len, void *ctx);
    void (*on_playback_progress)(uint32_t stream_id, uint32_t played_samples,
                                 uint32_t underruns, void *ctx);
    void (*on_playback_done)(uint32_t stream_id, uint32_t played_samples,
                             uint32_t underruns, void *ctx);
    void (*on_playback_stopped)(uint32_t stream_id, uint32_t played_samples,
                                const char *reason, void *ctx);
    void (*on_mic_level)(uint8_t level_pct, void *ctx);
    void (*on_spk_level)(uint8_t level_pct, void *ctx);
    void *ctx;
} voice_audio_callbacks_t;

typedef struct {
    bool running;
    bool muted;
    bool uplink_pcm_debug;
    bool pa_enabled;
    uint32_t active_stream_id;
    uint32_t uplink_packets_sent;
    uint32_t downlink_packets_rx;
    uint32_t downlink_decode_errors;
    uint32_t late_packets_dropped;
    uint32_t tx_underruns;
    uint32_t rx_overruns;
    uint32_t playback_played_samples;
    uint8_t mic_level_pct;
    int32_t voice_internal_ram_delta;
    int32_t voice_psram_delta;
} voice_audio_stats_t;

esp_err_t aec_audio_init(void);

/**
 * M3a Real-time Full-Duplex Voice Pipeline:
 *  - Native 16 kHz I2S0 (ES8311 DAC TX STD + ES7210 4-slot TDM RX)
 *  - ESP-SR AFE MMR (MIC1 + MIC2 + MIC3 hardware loopback AEC)
 *  - Bidirectional 16 kHz mono 20 ms Opus (or debug PCM S16LE)
 *  - Accurate 16 kHz I2S-clocked playback progress, playback_done, and instant barge-in stop
 *  - GPIO46 PA_CTRL automatic enable on playback and disable after silence tail
 */
esp_err_t aec_audio_voice_start(const voice_audio_callbacks_t *cbs,
                                bool uplink_pcm_debug,
                                float volume_db,
                                float mic_gain_db,
                                float ref_gain_db,
                                int nlp_level,
                                bool initial_muted);
void aec_audio_voice_request_fast_stop(void);
void aec_audio_voice_stop(void);
bool aec_audio_voice_is_running(void);
void aec_audio_voice_set_muted(bool muted);
bool aec_audio_voice_stream_start(uint32_t stream_id);
bool aec_audio_voice_push_downlink(uint8_t flags, const uint8_t *payload, uint16_t len);
void aec_audio_voice_stream_end(uint32_t stream_id);
void aec_audio_voice_stream_stop(uint32_t stream_id, const char *reason);
void aec_audio_voice_get_stats(voice_audio_stats_t *out);

/**
 * Runs a real hardware 4-slot TDM + ES8311 playback probe to verify slot order,
 * noise floor, gain headroom, and MIC3 playback cross-correlation/lag.
 */
esp_err_t aec_audio_run_slot_probe(float volume_db, float mic_gain_db, float ref_gain_db,
                                   uint32_t duration_ms, aec_slot_probe_result_t *out);

/**
 * Runs a real ESP-SR AFE benchmark ("MR" or "MMR") with either playback active
 * (measuring echo suppression ERLE) or tx_muted=true (measuring near-end speech / noise floor).
 */
esp_err_t aec_audio_run_afe_bench(const char *format, float volume_db,
                                  float mic_gain_db, float ref_gain_db,
                                  uint32_t duration_ms, bool tx_muted,
                                  aec_bench_result_t *out);

esp_err_t aec_audio_run_afe_bench_ex(const char *format, float volume_db,
                                     float mic_gain_db, float ref_gain_db,
                                     uint32_t duration_ms, bool tx_muted,
                                     int nlp_level, aec_bench_result_t *out);

/**
 * Runs a real 16 kHz mono 20 ms Opus encode + decode smoke test for resource budgeting.
 */
esp_err_t aec_audio_run_opus_smoke(opus_smoke_result_t *out);

/**
 * Starts/stops background full-duplex I2S DMA streaming (silence TX + 4-slot TDM RX)
 * to measure audio underruns during concurrent LVGL/ThorVG rendering in budget tests.
 */
esp_err_t aec_audio_bg_start(void);
void aec_audio_bg_stop(uint32_t *out_tx_underruns, uint32_t *out_rx_overruns, uint32_t *out_frames);

#ifdef __cplusplus
}
#endif
