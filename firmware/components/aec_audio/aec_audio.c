#include "aec_audio.h"
#include "board_peripherals.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "driver/gpio.h"
#include "driver/i2s_std.h"
#include "driver/i2s_tdm.h"
#include "esp_afe_config.h"
#include "esp_afe_sr_iface.h"
#include "esp_afe_sr_models.h"
#include "esp_codec_dev_defaults.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_opus_dec.h"
#include "esp_opus_enc.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#define TAG "aec_audio"

#define AUDIO_I2S_PORT     I2S_NUM_0
#define AUDIO_MCLK_PIN     GPIO_NUM_16
#define AUDIO_BCLK_PIN     GPIO_NUM_9
#define AUDIO_WS_PIN       GPIO_NUM_45
#define AUDIO_DOUT_PIN     GPIO_NUM_8
#define AUDIO_DIN_PIN      GPIO_NUM_10
#define AUDIO_PA_PIN       GPIO_NUM_46

#define AUDIO_MCLK_MULT    I2S_MCLK_MULTIPLE_512

static i2s_chan_handle_t s_tx_chan = NULL;
static i2s_chan_handle_t s_rx_chan = NULL;
static const audio_codec_ctrl_if_t *s_es8311_ctrl = NULL;
static const audio_codec_ctrl_if_t *s_es7210_ctrl = NULL;
static const audio_codec_gpio_if_t *s_gpio_if = NULL;
static const audio_codec_if_t *s_es8311_if = NULL;
static const audio_codec_if_t *s_es7210_if = NULL;
static bool s_initialized = false;

// Empirically detected slot mapping (defaults match ES7210 REG12=0x02: MIC1, MIC3, MIC2, MIC4)
static int s_slot_mic1 = 0;
static int s_slot_ref  = 1;
static int s_slot_mic2 = 2;

// Background duplex monitor for M0 concurrent render + audio underrun test
static volatile bool s_bg_running = false;
static TaskHandle_t s_bg_task = NULL;
static uint32_t s_bg_tx_underruns = 0;
static uint32_t s_bg_rx_overruns = 0;
static uint32_t s_bg_frames = 0;

// Deterministic speech-band test signal generator (300..3200 Hz band-limited pseudo-speech)
typedef struct {
    uint32_t lfsr;
    float lp1;
    float hp1;
    float prev_in;
    float phase1;
    float phase2;
} probe_gen_t;

static void probe_gen_init(probe_gen_t *g) {
    memset(g, 0, sizeof(*g));
    g->lfsr = 0xACE1u;
}

static int16_t probe_gen_next(probe_gen_t *g) {
    // 16-bit Galois LFSR white noise
    uint32_t bit = g->lfsr & 1u;
    g->lfsr >>= 1;
    if (bit) g->lfsr ^= 0xB400u;
    float noise = ((float)((int32_t)(g->lfsr & 0xFFFFu) - 32768)) / 32768.0f;

    // Simple 1-pole bandpass ~300..3000 Hz at 16 kHz
    g->lp1 += 0.45f * (noise - g->lp1);
    float hp = 0.88f * (g->hp1 + g->lp1 - g->prev_in);
    g->prev_in = g->lp1;
    g->hp1 = hp;

    // Mix with two voice-band tones (440 Hz + 1180 Hz) for crisp acoustic & electrical tracking
    g->phase1 += 2.0f * 3.14159265f * 440.0f / (float)AEC_AUDIO_SAMPLE_RATE;
    g->phase2 += 2.0f * 3.14159265f * 1180.0f / (float)AEC_AUDIO_SAMPLE_RATE;
    if (g->phase1 > 6.2831853f) g->phase1 -= 6.2831853f;
    if (g->phase2 > 6.2831853f) g->phase2 -= 6.2831853f;

    float s = 0.45f * hp + 0.18f * sinf(g->phase1) + 0.12f * sinf(g->phase2);
    if (s > 0.85f) s = 0.85f;
    if (s < -0.85f) s = -0.85f;
    return (int16_t)(s * 24000.0f);
}

static void configure_codec_gains(float volume_db, float mic_gain_db, float ref_gain_db, bool enable_tx) {
    esp_codec_dev_sample_info_t tx_fs = {
        .bits_per_sample = 16,
        .channel = 2,
        .channel_mask = 0,
        .sample_rate = AEC_AUDIO_SAMPLE_RATE,
        .mclk_multiple = AUDIO_MCLK_MULT,
    };
    esp_codec_dev_sample_info_t rx_fs = {
        .bits_per_sample = 16,
        .channel = 4,
        .channel_mask = 0x0F,
        .sample_rate = AEC_AUDIO_SAMPLE_RATE,
        .mclk_multiple = AUDIO_MCLK_MULT,
    };

    s_es7210_if->set_fs(s_es7210_if, &rx_fs);
    s_es7210_if->enable(s_es7210_if, true);
    s_es7210_if->mute_mic(s_es7210_if, false);
    // Physical MIC masks in ES7210: bit0=MIC1, bit1=MIC2, bit2=MIC3 (AEC ref), bit3=MIC4
    s_es7210_if->set_mic_channel_gain(s_es7210_if, ES7210_SEL_MIC1 | ES7210_SEL_MIC2, mic_gain_db);
    s_es7210_if->set_mic_channel_gain(s_es7210_if, ES7210_SEL_MIC3, ref_gain_db);
    s_es7210_if->set_mic_channel_gain(s_es7210_if, ES7210_SEL_MIC4, 0.0f);

    if (enable_tx) {
        s_es8311_if->set_fs(s_es8311_if, &tx_fs);
        s_es8311_if->enable(s_es8311_if, true);
        s_es8311_if->set_vol(s_es8311_if, volume_db);
        s_es8311_if->mute(s_es8311_if, false);
        gpio_set_level(AUDIO_PA_PIN, 1);
    } else {
        gpio_set_level(AUDIO_PA_PIN, 0);
        s_es8311_if->mute(s_es8311_if, true);
        s_es8311_if->enable(s_es8311_if, false);
    }
}

static void shutdown_codecs(void) {
    gpio_set_level(AUDIO_PA_PIN, 0);
    if (s_es8311_if) {
        s_es8311_if->mute(s_es8311_if, true);
        s_es8311_if->enable(s_es8311_if, false);
    }
    if (s_es7210_if) {
        s_es7210_if->enable(s_es7210_if, false);
    }
}

esp_err_t aec_audio_init(void) {
    if (s_initialized) return ESP_OK;

    i2c_master_bus_handle_t i2c_bus = board_get_i2c_bus();
    if (!i2c_bus) {
        ESP_LOGE(TAG, "Shared I2C bus not initialized");
        return ESP_ERR_INVALID_STATE;
    }

    // PA_CTRL (GPIO46): keep LOW until playback starts
    gpio_config_t pa_cfg = {
        .pin_bit_mask = (1ULL << AUDIO_PA_PIN),
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_ENABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&pa_cfg));
    gpio_set_level(AUDIO_PA_PIN, 0);

    // 1. ESP-IDF 6.1 full-duplex I2S0:
    //    TX STD (2 slots x 32-bit slot = 64 BCLK/LRCK) + RX TDM (4 slots x 16-bit = 64 BCLK/LRCK)
    //    MCLK = 512 * 16 kHz = 8.192 MHz => BCLK = 1.024 MHz => MCLK/BCLK = 8 (zero warnings)
    i2s_chan_config_t chan_cfg = I2S_CHANNEL_DEFAULT_CONFIG(AUDIO_I2S_PORT, I2S_ROLE_MASTER);
    chan_cfg.dma_desc_num = 6;
    chan_cfg.dma_frame_num = 320;  // 20 ms per DMA buffer at 16 kHz
    chan_cfg.auto_clear = true;
    ESP_ERROR_CHECK(i2s_new_channel(&chan_cfg, &s_tx_chan, &s_rx_chan));

    i2s_std_config_t std_cfg = {
        .clk_cfg = {
            .sample_rate_hz = AEC_AUDIO_SAMPLE_RATE,
            .clk_src = I2S_CLK_SRC_DEFAULT,
            .ext_clk_freq_hz = 0,
            .mclk_multiple = AUDIO_MCLK_MULT,
        },
        .slot_cfg = {
            .data_bit_width = I2S_DATA_BIT_WIDTH_16BIT,
            .slot_bit_width = I2S_SLOT_BIT_WIDTH_32BIT,  // 2 * 32 = 64 bits/frame matches 4 * 16 TDM!
            .slot_mode = I2S_SLOT_MODE_STEREO,
            .slot_mask = I2S_STD_SLOT_BOTH,
            .ws_width = 32,
            .ws_pol = false,
            .bit_shift = true,
            .left_align = true,
            .big_endian = false,
            .bit_order_lsb = false,
        },
        .gpio_cfg = {
            .mclk = AUDIO_MCLK_PIN,
            .bclk = AUDIO_BCLK_PIN,
            .ws = AUDIO_WS_PIN,
            .dout = AUDIO_DOUT_PIN,
            .din = I2S_GPIO_UNUSED,
            .invert_flags = { .mclk_inv = false, .bclk_inv = false, .ws_inv = false },
        },
    };

    i2s_tdm_config_t tdm_cfg = {
        .clk_cfg = {
            .sample_rate_hz = AEC_AUDIO_SAMPLE_RATE,
            .clk_src = I2S_CLK_SRC_DEFAULT,
            .ext_clk_freq_hz = 0,
            .mclk_multiple = AUDIO_MCLK_MULT,
            .bclk_div = 8,
        },
        .slot_cfg = {
            .data_bit_width = I2S_DATA_BIT_WIDTH_16BIT,
            .slot_bit_width = I2S_SLOT_BIT_WIDTH_16BIT,
            .slot_mode = I2S_SLOT_MODE_STEREO,
            .slot_mask = (i2s_tdm_slot_mask_t)(I2S_TDM_SLOT0 | I2S_TDM_SLOT1 | I2S_TDM_SLOT2 | I2S_TDM_SLOT3),
            .ws_width = I2S_TDM_AUTO_WS_WIDTH,  // 32 BCLKs (50% duty cycle)
            .ws_pol = false,
            .bit_shift = true,
            .left_align = false,
            .big_endian = false,
            .bit_order_lsb = false,
            .skip_mask = false,
            .total_slot = 4,
        },
        .gpio_cfg = {
            .mclk = AUDIO_MCLK_PIN,
            .bclk = AUDIO_BCLK_PIN,
            .ws = AUDIO_WS_PIN,
            .dout = I2S_GPIO_UNUSED,
            .din = AUDIO_DIN_PIN,
            .invert_flags = { .mclk_inv = false, .bclk_inv = false, .ws_inv = false },
        },
    };

    ESP_ERROR_CHECK(i2s_channel_init_std_mode(s_tx_chan, &std_cfg));
    ESP_ERROR_CHECK(i2s_channel_init_tdm_mode(s_rx_chan, &tdm_cfg));

    // 2. Codec control interfaces on shared I2C0
    s_gpio_if = audio_codec_new_gpio();
    audio_codec_i2c_cfg_t i2c_cfg = {
        .port = I2C_NUM_0,
        .addr = ES8311_CODEC_DEFAULT_ADDR,
        .bus_handle = i2c_bus,
    };
    s_es8311_ctrl = audio_codec_new_i2c_ctrl(&i2c_cfg);
    if (!s_es8311_ctrl) return ESP_FAIL;

    es8311_codec_cfg_t es8311_cfg = {0};
    es8311_cfg.ctrl_if = s_es8311_ctrl;
    es8311_cfg.gpio_if = s_gpio_if;
    es8311_cfg.codec_mode = ESP_CODEC_DEV_WORK_MODE_DAC;
    es8311_cfg.pa_pin = AUDIO_PA_PIN;
    es8311_cfg.pa_reverted = false;
    es8311_cfg.master_mode = false;
    es8311_cfg.use_mclk = true;
    es8311_cfg.mclk_div = 512;
    es8311_cfg.hw_gain.pa_voltage = 5.0f;
    es8311_cfg.hw_gain.codec_dac_voltage = 3.3f;
    s_es8311_if = es8311_codec_new(&es8311_cfg);
    if (!s_es8311_if) {
        ESP_LOGE(TAG, "ES8311 init failed");
        return ESP_FAIL;
    }

    i2c_cfg.addr = ES7210_CODEC_DEFAULT_ADDR;
    s_es7210_ctrl = audio_codec_new_i2c_ctrl(&i2c_cfg);
    if (!s_es7210_ctrl) return ESP_FAIL;

    es7210_codec_cfg_t es7210_cfg = {0};
    es7210_cfg.ctrl_if = s_es7210_ctrl;
    es7210_cfg.master_mode = false;
    es7210_cfg.mic_selected = ES7210_SEL_MIC1 | ES7210_SEL_MIC2 | ES7210_SEL_MIC3 | ES7210_SEL_MIC4;
    es7210_cfg.mclk_div = 512;
    s_es7210_if = es7210_codec_new(&es7210_cfg);
    if (!s_es7210_if) {
        ESP_LOGE(TAG, "ES7210 init failed");
        return ESP_FAIL;
    }

    shutdown_codecs();
    s_initialized = true;
    ESP_LOGI(TAG, "Audio duplex initialized (16 kHz, MCLK=512x, TX STD 32b-slot, RX TDM 4x16b)");
    return ESP_OK;
}

esp_err_t aec_audio_run_slot_probe(float volume_db, float mic_gain_db, float ref_gain_db,
                                   uint32_t duration_ms, aec_slot_probe_result_t *out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out));
    out->sample_rate = AEC_AUDIO_SAMPLE_RATE;
    out->mclk_multiple = 512;
    out->volume_db = volume_db;
    out->mic_gain_db = mic_gain_db;
    out->ref_gain_db = ref_gain_db;
    out->detected_ref_slot = -1;

    if (aec_audio_init() != ESP_OK) return ESP_FAIL;
    if (duration_ms < 500) duration_ms = 500;
    if (duration_ms > 3000) duration_ms = 3000;

    const size_t chunk_samples = 320;  // 20 ms
    int16_t *tx_stereo = heap_caps_calloc(chunk_samples * 2, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    int16_t *rx_tdm = heap_caps_calloc(chunk_samples * 4, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);

    // Record 4096 samples (~256 ms) in PSRAM during steady playback for exact cross-correlation
    const size_t corr_len = 4096;
    int16_t *tx_rec = heap_caps_calloc(corr_len, sizeof(int16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    int16_t *rx_rec[4] = {0};
    for (int s = 0; s < 4; ++s) {
        rx_rec[s] = heap_caps_calloc(corr_len, sizeof(int16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    }
    if (!tx_stereo || !rx_tdm || !tx_rec || !rx_rec[0] || !rx_rec[1] || !rx_rec[2] || !rx_rec[3]) {
        free(tx_stereo); free(rx_tdm); free(tx_rec);
        for (int s = 0; s < 4; ++s) free(rx_rec[s]);
        return ESP_ERR_NO_MEM;
    }

    ESP_ERROR_CHECK(i2s_channel_enable(s_tx_chan));
    ESP_ERROR_CHECK(i2s_channel_enable(s_rx_chan));

    // Phase 1: 300 ms silence baseline (PA off)
    configure_codec_gains(volume_db, mic_gain_db, ref_gain_db, false);
    vTaskDelay(pdMS_TO_TICKS(60));

    double sil_sq[4] = {0};
    size_t sil_samples = 0;
    const int sil_chunks = 15;  // 300 ms
    for (int c = 0; c < sil_chunks; ++c) {
        size_t bw = 0, br = 0;
        memset(tx_stereo, 0, chunk_samples * 2 * sizeof(int16_t));
        i2s_channel_write(s_tx_chan, tx_stereo, chunk_samples * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(100));
        if (i2s_channel_read(s_rx_chan, rx_tdm, chunk_samples * 4 * sizeof(int16_t), &br, pdMS_TO_TICKS(100)) == ESP_OK) {
            const size_t frames = br / (4 * sizeof(int16_t));
            if (c >= 3) {  // skip initial 60 ms ADC HPF settle
                for (size_t i = 0; i < frames; ++i) {
                    for (int s = 0; s < 4; ++s) {
                        int16_t v = rx_tdm[i * 4 + s];
                        int16_t av = (v == INT16_MIN) ? INT16_MAX : (int16_t)abs(v);
                        if (av > out->silence_peak[s]) out->silence_peak[s] = av;
                        sil_sq[s] += (double)v * (double)v;
                    }
                }
                sil_samples += frames;
            }
        }
    }
    if (sil_samples > 0) {
        for (int s = 0; s < 4; ++s) {
            out->silence_rms[s] = (float)sqrt(sil_sq[s] / (double)sil_samples);
        }
    }

    // Phase 2: Playback broadband test signal & capture all 4 TDM slots simultaneously
    configure_codec_gains(volume_db, mic_gain_db, ref_gain_db, true);
    probe_gen_t gen;
    probe_gen_init(&gen);

    // Pre-fill 2 TX DMA buffers so DAC runs glitch-free
    for (int p = 0; p < 2; ++p) {
        for (size_t i = 0; i < chunk_samples; ++i) {
            int16_t s = probe_gen_next(&gen);
            tx_stereo[i * 2] = s;
            tx_stereo[i * 2 + 1] = s;
        }
        size_t bw = 0;
        i2s_channel_write(s_tx_chan, tx_stereo, chunk_samples * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(100));
    }

    double play_sq[4] = {0};
    size_t play_samples = 0;
    size_t rec_pos = 0;
    const int play_chunks = (int)(duration_ms / 20u);

    for (int c = 0; c < play_chunks; ++c) {
        for (size_t i = 0; i < chunk_samples; ++i) {
            int16_t s = probe_gen_next(&gen);
            tx_stereo[i * 2] = s;
            tx_stereo[i * 2 + 1] = s;
        }
        size_t bw = 0, br = 0;
        if (i2s_channel_write(s_tx_chan, tx_stereo, chunk_samples * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(100)) != ESP_OK ||
            bw != chunk_samples * 2 * sizeof(int16_t)) {
            out->tx_underruns++;
        }
        if (i2s_channel_read(s_rx_chan, rx_tdm, chunk_samples * 4 * sizeof(int16_t), &br, pdMS_TO_TICKS(100)) != ESP_OK ||
            br != chunk_samples * 4 * sizeof(int16_t)) {
            out->rx_overruns++;
            continue;
        }

        if (c >= 10) {  // skip first 200 ms ramp-up
            for (size_t i = 0; i < chunk_samples; ++i) {
                for (int s = 0; s < 4; ++s) {
                    int16_t v = rx_tdm[i * 4 + s];
                    int16_t av = (v == INT16_MIN) ? INT16_MAX : (int16_t)abs(v);
                    if (av > out->play_peak[s]) out->play_peak[s] = av;
                    if (av >= 32000) out->play_clip_count[s]++;
                    play_sq[s] += (double)v * (double)v;
                }
                if (rec_pos < corr_len) {
                    tx_rec[rec_pos] = tx_stereo[i * 2];
                    for (int s = 0; s < 4; ++s) {
                        rx_rec[s][rec_pos] = rx_tdm[i * 4 + s];
                    }
                    rec_pos++;
                }
            }
            play_samples += chunk_samples;
        }
    }

    // Flush silence & disable PA cleanly
    memset(tx_stereo, 0, chunk_samples * 2 * sizeof(int16_t));
    size_t bw = 0;
    i2s_channel_write(s_tx_chan, tx_stereo, chunk_samples * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(100));
    shutdown_codecs();
    i2s_channel_disable(s_tx_chan);
    i2s_channel_disable(s_rx_chan);

    if (play_samples > 0) {
        for (int s = 0; s < 4; ++s) {
            out->play_rms[s] = (float)sqrt(play_sq[s] / (double)play_samples);
        }
    }

    // Cross-correlate TX waveform against each RX slot across lags [-640 .. +640]
    // (because pre-fill buffered ~640 TX samples ahead of RX read!)
    const int min_lag = -800;
    const int max_lag = 160;
    const size_t eval_start = 850;
    const size_t eval_len = (rec_pos > eval_start + 200) ? (rec_pos - eval_start - 200) : 0;

    if (eval_len >= 512) {
        double tx_energy = 0.0;
        for (size_t i = 0; i < eval_len; ++i) {
            double x = (double)tx_rec[eval_start + i];
            tx_energy += x * x;
        }

        float best_ref_score = 0.0f;
        for (int s = 0; s < 4; ++s) {
            float best_abs_r = 0.0f;
            float best_r = 0.0f;
            int best_l = 0;

            // Coarse stride-2 search then fine +-2 refinement for speed
            for (int lag = min_lag; lag <= max_lag; lag += 2) {
                double num = 0.0, rx_e = 0.0;
                for (size_t i = 0; i < eval_len; i += 2) {
                    double x = (double)tx_rec[eval_start + i];
                    double y = (double)rx_rec[s][(size_t)((int)eval_start + (int)i + lag)];
                    num += x * y;
                    rx_e += y * y;
                }
                double denom = sqrt(tx_energy * 0.5 * rx_e);
                float r = (denom > 1e-6) ? (float)(num / denom) : 0.0f;
                if (fabsf(r) > best_abs_r) {
                    best_abs_r = fabsf(r);
                    best_r = r;
                    best_l = lag;
                }
            }
            // Fine search around best_l
            for (int lag = best_l - 2; lag <= best_l + 2; ++lag) {
                if (lag < min_lag || lag > max_lag) continue;
                double num = 0.0, rx_e = 0.0;
                for (size_t i = 0; i < eval_len; ++i) {
                    double x = (double)tx_rec[eval_start + i];
                    double y = (double)rx_rec[s][(size_t)((int)eval_start + (int)i + lag)];
                    num += x * y;
                    rx_e += y * y;
                }
                double denom = sqrt(tx_energy * rx_e);
                float r = (denom > 1e-6) ? (float)(num / denom) : 0.0f;
                if (fabsf(r) > best_abs_r) {
                    best_abs_r = fabsf(r);
                    best_r = r;
                    best_l = lag;
                }
            }

            out->max_corr[s] = best_r;
            out->best_lag[s] = best_l;
            if (best_abs_r > best_ref_score && out->play_rms[s] > 150.0f) {
                best_ref_score = best_abs_r;
                out->detected_ref_slot = s;
            }
        }
        // Hardware loopback (MIC3) shows strong correlation (|r| >= 0.50, typically -0.60 due to RC/phase)
        // AND leads acoustic echo slots in lag while staying quiet during mute.
        out->ref_tracks_playback = (out->detected_ref_slot >= 0 && best_ref_score >= 0.50f);
        if (out->ref_tracks_playback) {
            s_slot_ref = out->detected_ref_slot;
            // Assign remaining active slots to MIC1 and MIC2
            if (s_slot_ref == 1) {
                s_slot_mic1 = 0;
                s_slot_mic2 = 2;
            } else if (s_slot_ref == 2) {
                s_slot_mic1 = 0;
                s_slot_mic2 = 1;
            }
        }
    }

    free(tx_stereo);
    free(rx_tdm);
    free(tx_rec);
    for (int s = 0; s < 4; ++s) free(rx_rec[s]);

    out->ok = true;
    return ESP_OK;
}

typedef struct {
    const esp_afe_sr_iface_t *iface;
    esp_afe_sr_data_t *data;
    volatile bool stop;
    int warmup_chunks;
    double out_sq;
    size_t out_samples;
    int16_t out_peak;
    uint32_t chunks;
    uint64_t total_us;
    uint32_t max_us;
    SemaphoreHandle_t done_sem;
} afe_fetch_ctx_t;

static void afe_fetch_task(void *arg) {
    afe_fetch_ctx_t *ctx = (afe_fetch_ctx_t *)arg;
    while (!ctx->stop) {
        const int64_t t0 = esp_timer_get_time();
        afe_fetch_result_t *res = ctx->iface->fetch_with_delay(ctx->data, pdMS_TO_TICKS(100));
        const uint32_t dt = (uint32_t)(esp_timer_get_time() - t0);
        if (!res || res->ret_value == ESP_FAIL || res->data_size <= 0) {
            continue;
        }
        ctx->chunks++;
        ctx->total_us += dt;
        if (dt > ctx->max_us) ctx->max_us = dt;

        if ((int)ctx->chunks > ctx->warmup_chunks) {
            const size_t n = (size_t)res->data_size / sizeof(int16_t);
            for (size_t i = 0; i < n; ++i) {
                int16_t v = res->data[i];
                int16_t av = (v == INT16_MIN) ? INT16_MAX : (int16_t)abs(v);
                if (av > ctx->out_peak) ctx->out_peak = av;
                ctx->out_sq += (double)v * (double)v;
            }
            ctx->out_samples += n;
        }
    }
    xSemaphoreGive(ctx->done_sem);
    vTaskDelete(NULL);
}

esp_err_t aec_audio_run_afe_bench(const char *format, float volume_db,
                                  float mic_gain_db, float ref_gain_db,
                                  uint32_t duration_ms, bool tx_muted,
                                  aec_bench_result_t *out) {
    return aec_audio_run_afe_bench_ex(format, volume_db, mic_gain_db, ref_gain_db,
                                      duration_ms, tx_muted, AEC_NLP_LEVEL_AGGR, out);
}

esp_err_t aec_audio_run_afe_bench_ex(const char *format, float volume_db,
                                     float mic_gain_db, float ref_gain_db,
                                     uint32_t duration_ms, bool tx_muted,
                                     int nlp_level, aec_bench_result_t *out) {
    if (!format || !out) return ESP_ERR_INVALID_ARG;
    aec_audio_voice_stop();
    memset(out, 0, sizeof(*out));
    strlcpy(out->format, format, sizeof(out->format));
    out->mic1_slot = s_slot_mic1;
    out->mic2_slot = s_slot_mic2;
    out->ref_slot = s_slot_ref;
    out->tx_muted = tx_muted;
    if (nlp_level < AEC_NLP_LEVEL_NORMAL) nlp_level = AEC_NLP_LEVEL_NORMAL;
    if (nlp_level > AEC_NLP_LEVEL_VERYAGGR) nlp_level = AEC_NLP_LEVEL_VERYAGGR;
    out->nlp_level = nlp_level;

    const bool is_mmr = (strcmp(format, "MMR") == 0);
    const int afe_ch = is_mmr ? 3 : 2;

    if (aec_audio_init() != ESP_OK) return ESP_FAIL;
    if (duration_ms < 1200) duration_ms = 1200;
    if (duration_ms > 8000) duration_ms = 8000;

    const size_t int_before = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const size_t psram_before = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);

    afe_config_t *afe_cfg = afe_config_init(format, NULL, AFE_TYPE_VC, AFE_MODE_HIGH_PERF);
    if (!afe_cfg) {
        ESP_LOGE(TAG, "afe_config_init(%s) failed", format);
        return ESP_FAIL;
    }
    afe_cfg->aec_init = true;
    afe_cfg->aec_mode = AEC_MODE_VOIP_HIGH_PERF;
    afe_cfg->aec_nlp_level = (aec_nlp_level_t)nlp_level;
    afe_cfg->se_init = is_mmr;
    afe_cfg->ns_init = false;
    afe_cfg->vad_init = false;
    afe_cfg->wakenet_init = false;
    afe_cfg->agc_init = false;
    afe_cfg->memory_alloc_mode = AFE_MEMORY_ALLOC_MORE_PSRAM;
    afe_cfg->afe_perferred_core = 1;
    afe_cfg->afe_perferred_priority = 5;

    const esp_afe_sr_iface_t *afe_iface = esp_afe_handle_from_config(afe_cfg);
    esp_afe_sr_data_t *afe_data = afe_iface ? afe_iface->create_from_config(afe_cfg) : NULL;
    afe_config_free(afe_cfg);

    if (!afe_iface || !afe_data) {
        ESP_LOGE(TAG, "Failed to create AFE instance for %s", format);
        return ESP_FAIL;
    }

    const size_t int_after = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const size_t psram_after = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    out->internal_ram_delta = (int32_t)int_before - (int32_t)int_after;
    out->psram_delta = (int32_t)psram_before - (int32_t)psram_after;
    out->feed_chunksize = afe_iface->get_feed_chunksize(afe_data);
    out->fetch_chunksize = afe_iface->get_fetch_chunksize(afe_data);

    const size_t feed_samples = (size_t)out->feed_chunksize;
    int16_t *tx_stereo = heap_caps_calloc(feed_samples * 2, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    int16_t *rx_tdm = heap_caps_calloc(feed_samples * 4, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    int16_t *afe_in = heap_caps_calloc(feed_samples * (size_t)afe_ch, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);

    afe_fetch_ctx_t fctx = {
        .iface = afe_iface,
        .data = afe_data,
        .stop = false,
        .warmup_chunks = (int)((800 * AEC_AUDIO_SAMPLE_RATE / 1000) / (uint32_t)out->fetch_chunksize),
        .done_sem = xSemaphoreCreateBinary(),
    };
    xTaskCreatePinnedToCore(afe_fetch_task, "m0_afe_fetch", 6144, &fctx, 6, NULL, 1);

    ESP_ERROR_CHECK(i2s_channel_enable(s_tx_chan));
    ESP_ERROR_CHECK(i2s_channel_enable(s_rx_chan));
    configure_codec_gains(volume_db, mic_gain_db, ref_gain_db, !tx_muted);

    probe_gen_t gen;
    probe_gen_init(&gen);

    // Pre-fill 1 TX buffer
    if (!tx_muted) {
        for (size_t i = 0; i < feed_samples; ++i) {
            int16_t s = probe_gen_next(&gen);
            tx_stereo[i * 2] = s;
            tx_stereo[i * 2 + 1] = s;
        }
    }
    size_t bw = 0;
    i2s_channel_write(s_tx_chan, tx_stereo, feed_samples * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(100));

    const int total_chunks = (int)((duration_ms * AEC_AUDIO_SAMPLE_RATE / 1000u) / (uint32_t)feed_samples);
    const int warmup_feed_chunks = (int)((800u * AEC_AUDIO_SAMPLE_RATE / 1000u) / (uint32_t)feed_samples);
    double m1_sq = 0.0, m2_sq = 0.0, ref_sq = 0.0;
    size_t steady_samples = 0;

    for (int c = 0; c < total_chunks; ++c) {
        if (tx_muted) {
            memset(tx_stereo, 0, feed_samples * 2 * sizeof(int16_t));
        } else {
            for (size_t i = 0; i < feed_samples; ++i) {
                int16_t s = probe_gen_next(&gen);
                tx_stereo[i * 2] = s;
                tx_stereo[i * 2 + 1] = s;
            }
        }
        size_t br = 0;
        if (i2s_channel_write(s_tx_chan, tx_stereo, feed_samples * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(100)) != ESP_OK ||
            bw != feed_samples * 2 * sizeof(int16_t)) {
            out->tx_underruns++;
        }
        if (i2s_channel_read(s_rx_chan, rx_tdm, feed_samples * 4 * sizeof(int16_t), &br, pdMS_TO_TICKS(100)) != ESP_OK ||
            br != feed_samples * 4 * sizeof(int16_t)) {
            out->rx_overruns++;
            continue;
        }

        for (size_t i = 0; i < feed_samples; ++i) {
            const int16_t m1 = rx_tdm[i * 4 + s_slot_mic1];
            const int16_t m2 = rx_tdm[i * 4 + s_slot_mic2];
            const int16_t rf = rx_tdm[i * 4 + s_slot_ref];
            if (is_mmr) {
                afe_in[i * 3 + 0] = m1;
                afe_in[i * 3 + 1] = m2;
                afe_in[i * 3 + 2] = rf;
            } else {
                afe_in[i * 2 + 0] = m1;
                afe_in[i * 2 + 1] = rf;
            }
            if (c >= warmup_feed_chunks) {
                m1_sq += (double)m1 * (double)m1;
                m2_sq += (double)m2 * (double)m2;
                ref_sq += (double)rf * (double)rf;
                int16_t ar = (rf == INT16_MIN) ? INT16_MAX : (int16_t)abs(rf);
                if (ar > out->ref_peak) out->ref_peak = ar;
            }
        }
        if (c >= warmup_feed_chunks) {
            steady_samples += feed_samples;
        }
        afe_iface->feed(afe_data, afe_in);
    }

    // Stop fetch task cleanly
    fctx.stop = true;
    xSemaphoreTake(fctx.done_sem, pdMS_TO_TICKS(1000));
    vSemaphoreDelete(fctx.done_sem);

    memset(tx_stereo, 0, feed_samples * 2 * sizeof(int16_t));
    i2s_channel_write(s_tx_chan, tx_stereo, feed_samples * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(100));
    shutdown_codecs();
    i2s_channel_disable(s_tx_chan);
    i2s_channel_disable(s_rx_chan);

    afe_iface->destroy(afe_data);
    free(tx_stereo);
    free(rx_tdm);
    free(afe_in);

    if (steady_samples > 0) {
        out->mic1_rms = (float)sqrt(m1_sq / (double)steady_samples);
        out->mic2_rms = (float)sqrt(m2_sq / (double)steady_samples);
        out->ref_rms = (float)sqrt(ref_sq / (double)steady_samples);
    }
    if (fctx.out_samples > 0) {
        out->afe_out_rms = (float)sqrt(fctx.out_sq / (double)fctx.out_samples);
    }
    out->afe_out_peak = fctx.out_peak;
    out->afe_chunks = fctx.chunks;
    out->avg_afe_us = (fctx.chunks > 0) ? (uint32_t)(fctx.total_us / fctx.chunks) : 0;
    out->max_afe_us = fctx.max_us;
    if (out->mic1_rms > 1.0f && out->afe_out_rms > 0.5f) {
        out->erle_db = 20.0f * log10f(out->mic1_rms / out->afe_out_rms);
    }
    out->ok = true;
    return ESP_OK;
}

esp_err_t aec_audio_run_opus_smoke(opus_smoke_result_t *out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out));

    const size_t int0 = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const size_t ps0 = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);

    esp_opus_enc_config_t enc_cfg = {
        .sample_rate = 16000,
        .channel = 1,
        .bits_per_sample = 16,
        .bitrate = 24000,
        .frame_duration = ESP_OPUS_ENC_FRAME_DURATION_20_MS,
        .application_mode = ESP_OPUS_ENC_APPLICATION_VOIP,
        .complexity = 2,
        .enable_fec = false,
        .enable_dtx = false,
        .enable_vbr = true,
    };
    void *enc = NULL;
    if (esp_opus_enc_open(&enc_cfg, sizeof(enc_cfg), &enc) != ESP_AUDIO_ERR_OK || !enc) {
        ESP_LOGE(TAG, "esp_opus_enc_open failed");
        return ESP_FAIL;
    }

    const size_t int1 = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const size_t ps1 = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    out->enc_internal_delta = (int32_t)int0 - (int32_t)int1;
    out->enc_psram_delta = (int32_t)ps0 - (int32_t)ps1;

    esp_opus_dec_cfg_t dec_cfg = {
        .sample_rate = 16000,
        .channel = 1,
        .frame_duration = ESP_OPUS_DEC_FRAME_DURATION_20_MS,
        .self_delimited = false,
    };
    void *dec = NULL;
    if (esp_opus_dec_open(&dec_cfg, sizeof(dec_cfg), &dec) != ESP_AUDIO_ERR_OK || !dec) {
        esp_opus_enc_close(enc);
        ESP_LOGE(TAG, "esp_opus_dec_open failed");
        return ESP_FAIL;
    }

    const size_t int2 = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const size_t ps2 = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    out->dec_internal_delta = (int32_t)int1 - (int32_t)int2;
    out->dec_psram_delta = (int32_t)ps1 - (int32_t)ps2;

    int in_sz = 0, out_sz = 0;
    esp_opus_enc_get_frame_size(enc, &in_sz, &out_sz);
    int16_t *pcm_in = malloc((size_t)in_sz);
    uint8_t *opus_buf = malloc((size_t)out_sz);
    uint8_t *pcm_out = malloc((size_t)in_sz * 2);

    probe_gen_t gen;
    probe_gen_init(&gen);
    uint64_t enc_us_sum = 0, dec_us_sum = 0;
    uint32_t enc_bytes_sum = 0;
    const int total_frames = 50;  // 1 second of 20 ms frames

    for (int f = 0; f < total_frames; ++f) {
        for (int i = 0; i < in_sz / 2; ++i) {
            pcm_in[i] = probe_gen_next(&gen);
        }
        esp_audio_enc_in_frame_t ein = { .buffer = (uint8_t *)pcm_in, .len = (uint32_t)in_sz };
        esp_audio_enc_out_frame_t eout = { .buffer = opus_buf, .len = (uint32_t)out_sz, .encoded_bytes = 0 };
        int64_t t0 = esp_timer_get_time();
        esp_audio_err_t er = esp_opus_enc_process(enc, &ein, &eout);
        uint32_t te = (uint32_t)(esp_timer_get_time() - t0);
        if (er != ESP_AUDIO_ERR_OK || eout.encoded_bytes == 0) continue;

        enc_us_sum += te;
        if (te > out->max_enc_us) out->max_enc_us = te;
        enc_bytes_sum += eout.encoded_bytes;
        if ((int)eout.encoded_bytes > out->max_encoded_bytes) out->max_encoded_bytes = (int)eout.encoded_bytes;

        esp_audio_dec_in_raw_t din = { .buffer = opus_buf, .len = eout.encoded_bytes, .consumed = 0, .frame_recover = ESP_AUDIO_DEC_RECOVERY_NONE };
        esp_audio_dec_out_frame_t dout = { .buffer = pcm_out, .len = (uint32_t)in_sz * 2, .decoded_size = 0 };
        esp_audio_dec_info_t dinfo = {0};
        t0 = esp_timer_get_time();
        esp_audio_err_t dr = esp_opus_dec_decode(dec, &din, &dout, &dinfo);
        uint32_t td = (uint32_t)(esp_timer_get_time() - t0);
        if (dr == ESP_AUDIO_ERR_OK && dout.decoded_size == (uint32_t)in_sz) {
            dec_us_sum += td;
            if (td > out->max_dec_us) out->max_dec_us = td;
            out->frames_tested++;
        }
    }

    if (out->frames_tested > 0) {
        out->avg_encoded_bytes = (int)(enc_bytes_sum / (uint32_t)out->frames_tested);
        out->avg_enc_us = (uint32_t)(enc_us_sum / (uint32_t)out->frames_tested);
        out->avg_dec_us = (uint32_t)(dec_us_sum / (uint32_t)out->frames_tested);
        out->ok = true;
    }

    free(pcm_in);
    free(opus_buf);
    free(pcm_out);
    esp_opus_dec_close(dec);
    esp_opus_enc_close(enc);
    return out->ok ? ESP_OK : ESP_FAIL;
}

static void bg_duplex_task(void *arg) {
    (void)arg;
    const size_t chunk = 320;
    int16_t *tx_buf = heap_caps_calloc(chunk * 2, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    int16_t *rx_buf = heap_caps_calloc(chunk * 4, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);

    ESP_ERROR_CHECK(i2s_channel_enable(s_tx_chan));
    ESP_ERROR_CHECK(i2s_channel_enable(s_rx_chan));
    configure_codec_gains(-18.0f, 24.0f, 0.0f, false);

    while (s_bg_running) {
        size_t bw = 0, br = 0;
        if (i2s_channel_write(s_tx_chan, tx_buf, chunk * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(60)) != ESP_OK ||
            bw != chunk * 2 * sizeof(int16_t)) {
            s_bg_tx_underruns++;
        }
        if (i2s_channel_read(s_rx_chan, rx_buf, chunk * 4 * sizeof(int16_t), &br, pdMS_TO_TICKS(60)) != ESP_OK ||
            br != chunk * 4 * sizeof(int16_t)) {
            s_bg_rx_overruns++;
        } else {
            s_bg_frames++;
        }
    }

    shutdown_codecs();
    i2s_channel_disable(s_tx_chan);
    i2s_channel_disable(s_rx_chan);
    free(tx_buf);
    free(rx_buf);
    s_bg_task = NULL;
    vTaskDelete(NULL);
}

esp_err_t aec_audio_bg_start(void) {
    if (aec_audio_init() != ESP_OK) return ESP_FAIL;
    if (s_bg_running) return ESP_OK;
    s_bg_tx_underruns = 0;
    s_bg_rx_overruns = 0;
    s_bg_frames = 0;
    s_bg_running = true;
    BaseType_t ok = xTaskCreatePinnedToCore(bg_duplex_task, "audio_bg", 4096, NULL, 7, &s_bg_task, 0);
    return (ok == pdPASS) ? ESP_OK : ESP_ERR_NO_MEM;
}

void aec_audio_bg_stop(uint32_t *out_tx_underruns, uint32_t *out_rx_overruns, uint32_t *out_frames) {
    s_bg_running = false;
    for (int i = 0; i < 50 && s_bg_task != NULL; ++i) {
        vTaskDelay(pdMS_TO_TICKS(20));
    }
    if (out_tx_underruns) *out_tx_underruns = s_bg_tx_underruns;
    if (out_rx_overruns) *out_rx_overruns = s_bg_rx_overruns;
    if (out_frames) *out_frames = s_bg_frames;
}

// ============================================================================
// M3a Real-time Full-Duplex Voice Pipeline (I2S 16kHz + AFE MMR + Opus + PA_CTRL)
// ============================================================================

#define VOICE_PCM_RING_SAMPLES   65536u  // 4.096 s @ 16 kHz mono (128 KiB PSRAM)
#define VOICE_PCM_RING_MASK      (VOICE_PCM_RING_SAMPLES - 1u)
#define VOICE_DMA_LAG_SAMPLES    512u    // 32 ms I2S TX DMA pipeline lag
#define VOICE_PREBUF_SAMPLES     960u    // 60 ms playout jitter prebuffer
#define VOICE_PA_IDLE_CHUNKS     16u     // ~256 ms silent tail before PA_CTRL=0
#define VOICE_DOWN_Q_DEPTH       48u
#define VOICE_CLOSED_STREAMS_MAX 16u

typedef struct {
    uint8_t flags;
    uint32_t stream_id;
    uint32_t sample_offset;
    uint16_t len;
    uint8_t *data;
} voice_down_pkt_t;

typedef struct {
    SemaphoreHandle_t lock;
    QueueHandle_t down_q;
    SemaphoreHandle_t done_i2s;
    SemaphoreHandle_t done_up;
    SemaphoreHandle_t done_down;
    TaskHandle_t task_up;
    TaskHandle_t task_down;

    volatile bool running;
    volatile bool stop_req;
    volatile bool muted;
    bool uplink_pcm_debug;
    float volume_db;
    float mic_gain_db;
    float ref_gain_db;
    int nlp_level;

    const esp_afe_sr_iface_t *afe_iface;
    esp_afe_sr_data_t *afe_data;
    int feed_chunksize;
    int fetch_chunksize;

    // PSRAM circular PCM buffer for active playback stream
    int16_t *pcm_ring;
    uint32_t ring_head;
    uint32_t ring_tail;

    // Active playback stream state (protected by lock)
    uint32_t active_stream_id;
    bool stream_active;
    bool stream_playout_started;
    bool stream_eos_received;
    int64_t stream_first_pkt_ms;
    uint32_t stream_enqueued_samples;
    uint32_t stream_fed_dma_samples;
    uint32_t stream_drain_zeros;
    uint32_t stream_played_samples;
    uint32_t stream_underruns;
    uint32_t last_progress_reported;
    uint32_t silent_chunks_since_audio;
    bool pa_enabled;
    bool force_pa_off;

    // Ring of recently stopped/finished stream IDs to strictly reject late packets
    uint32_t closed_streams[VOICE_CLOSED_STREAMS_MAX];
    uint8_t closed_idx;

    // Uplink sequence state
    uint32_t uplink_stream_id;
    uint32_t uplink_sample_offset;

    voice_audio_callbacks_t cbs;
    voice_audio_stats_t stats;
} voice_engine_t;

static voice_engine_t s_voice = {0};
static StaticSemaphore_t s_voice_lifecycle_lock_buf;
static SemaphoreHandle_t s_voice_lifecycle_lock = NULL;
static StaticSemaphore_t s_voice_data_lock_buf;
static SemaphoreHandle_t s_voice_data_lock = NULL;

static void ensure_voice_locks(void) {
    if (!s_voice_lifecycle_lock) {
        s_voice_lifecycle_lock = xSemaphoreCreateMutexStatic(&s_voice_lifecycle_lock_buf);
    }
    if (!s_voice_data_lock) {
        s_voice_data_lock = xSemaphoreCreateMutexStatic(&s_voice_data_lock_buf);
    }
}

static void aec_audio_voice_stop_locked(void);

static inline uint32_t ring_count_locked(void) {
    return s_voice.ring_head - s_voice.ring_tail;
}

static inline uint32_t ring_free_locked(void) {
    return VOICE_PCM_RING_SAMPLES - (s_voice.ring_head - s_voice.ring_tail);
}

static void ring_clear_locked(void) {
    s_voice.ring_head = 0;
    s_voice.ring_tail = 0;
}

static uint32_t ring_push_locked(const int16_t *samples, uint32_t count) {
    if (!s_voice.pcm_ring || count == 0) return 0;
    uint32_t avail = ring_free_locked();
    if (count > avail) count = avail;
    for (uint32_t i = 0; i < count; ++i) {
        s_voice.pcm_ring[(s_voice.ring_head + i) & VOICE_PCM_RING_MASK] = samples[i];
    }
    s_voice.ring_head += count;
    return count;
}

static uint32_t ring_pop_locked(int16_t *out, uint32_t max_count) {
    if (!s_voice.pcm_ring || max_count == 0) return 0;
    uint32_t cnt = ring_count_locked();
    if (cnt > max_count) cnt = max_count;
    for (uint32_t i = 0; i < cnt; ++i) {
        out[i] = s_voice.pcm_ring[(s_voice.ring_tail + i) & VOICE_PCM_RING_MASK];
    }
    s_voice.ring_tail += cnt;
    return cnt;
}

static bool is_stream_closed_locked(uint32_t stream_id) {
    if (stream_id == 0) return true;
    for (uint8_t i = 0; i < VOICE_CLOSED_STREAMS_MAX; ++i) {
        if (s_voice.closed_streams[i] == stream_id) return true;
    }
    return false;
}

static void mark_stream_closed_locked(uint32_t stream_id) {
    if (stream_id == 0) return;
    if (!is_stream_closed_locked(stream_id)) {
        s_voice.closed_streams[s_voice.closed_idx] = stream_id;
        s_voice.closed_idx = (uint8_t)((s_voice.closed_idx + 1u) % VOICE_CLOSED_STREAMS_MAX);
    }
}

static void drain_down_queue(void) {
    if (!s_voice.down_q) return;
    voice_down_pkt_t pkt;
    while (xQueueReceive(s_voice.down_q, &pkt, 0) == pdTRUE) {
        free(pkt.data);
    }
}

static void voice_set_pa(bool enable) {
    if (s_voice.pa_enabled == enable) return;
    if (enable) {
        if (s_es8311_if) {
            s_es8311_if->enable(s_es8311_if, true);
            s_es8311_if->set_vol(s_es8311_if, s_voice.volume_db);
            s_es8311_if->mute(s_es8311_if, false);
        }
        gpio_set_level(AUDIO_PA_PIN, 1);
    } else {
        gpio_set_level(AUDIO_PA_PIN, 0);
        if (s_es8311_if) {
            s_es8311_if->mute(s_es8311_if, true);
        }
    }
    s_voice.pa_enabled = enable;
    s_voice.stats.pa_enabled = enable;
}

static void voice_down_task(void *arg) {
    (void)arg;
    esp_opus_dec_cfg_t dec_cfg = {
        .sample_rate = AEC_AUDIO_SAMPLE_RATE,
        .channel = 1,
        .frame_duration = ESP_OPUS_DEC_FRAME_DURATION_20_MS,
        .self_delimited = false,
    };
    void *dec = NULL;
    if (esp_opus_dec_open(&dec_cfg, sizeof(dec_cfg), &dec) != ESP_AUDIO_ERR_OK) {
        ESP_LOGE(TAG, "voice_down_task: esp_opus_dec_open failed");
        dec = NULL;
    }

    int16_t *pcm_out = heap_caps_malloc(AEC_AUDIO_FRAME_SAMPLES * 2 * sizeof(int16_t),
                                        MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);

    voice_down_pkt_t pkt;
    while (!s_voice.stop_req) {
        if (xQueueReceive(s_voice.down_q, &pkt, pdMS_TO_TICKS(30)) != pdTRUE) {
            continue;
        }
        if (!pkt.data || pkt.len == 0) {
            free(pkt.data);
            continue;
        }

        bool valid = false;
        xSemaphoreTake(s_voice.lock, portMAX_DELAY);
        valid = (!s_voice.muted && s_voice.stream_active &&
                 pkt.stream_id == s_voice.active_stream_id &&
                 !is_stream_closed_locked(pkt.stream_id));
        if (!valid) {
            s_voice.stats.late_packets_dropped++;
        }
        xSemaphoreGive(s_voice.lock);

        if (!valid || !pcm_out) {
            free(pkt.data);
            continue;
        }

        uint32_t decoded_samples = 0;
        if (pkt.flags == AEC_AUDIO_FLAG_PCM) {
            uint32_t samp = pkt.len / sizeof(int16_t);
            if (samp > AEC_AUDIO_FRAME_SAMPLES * 2u) samp = AEC_AUDIO_FRAME_SAMPLES * 2u;
            memcpy(pcm_out, pkt.data, samp * sizeof(int16_t));
            decoded_samples = samp;
        } else if (pkt.flags == AEC_AUDIO_FLAG_OPUS && dec) {
            esp_audio_dec_in_raw_t din = {
                .buffer = pkt.data,
                .len = pkt.len,
                .consumed = 0,
                .frame_recover = ESP_AUDIO_DEC_RECOVERY_NONE,
            };
            esp_audio_dec_out_frame_t dout = {
                .buffer = (uint8_t *)pcm_out,
                .len = AEC_AUDIO_FRAME_SAMPLES * 2 * sizeof(int16_t),
                .decoded_size = 0,
            };
            esp_audio_dec_info_t dinfo = {0};
            if (esp_opus_dec_decode(dec, &din, &dout, &dinfo) == ESP_AUDIO_ERR_OK &&
                dout.decoded_size >= sizeof(int16_t)) {
                decoded_samples = dout.decoded_size / sizeof(int16_t);
            } else {
                xSemaphoreTake(s_voice.lock, portMAX_DELAY);
                s_voice.stats.downlink_decode_errors++;
                xSemaphoreGive(s_voice.lock);
            }
        }
        free(pkt.data);

        if (decoded_samples > 0) {
            // Re-check stream validity right before pushing into PCM ring (zero barge-in race!)
            xSemaphoreTake(s_voice.lock, portMAX_DELAY);
            if (!s_voice.muted && s_voice.stream_active &&
                pkt.stream_id == s_voice.active_stream_id &&
                !is_stream_closed_locked(pkt.stream_id)) {
                if (s_voice.stream_first_pkt_ms == 0) {
                    s_voice.stream_first_pkt_ms = esp_timer_get_time() / 1000;
                }
                const uint32_t pushed = ring_push_locked(pcm_out, decoded_samples);
                s_voice.stream_enqueued_samples += pushed;
                s_voice.stats.downlink_packets_rx++;
            } else {
                s_voice.stats.late_packets_dropped++;
            }
            xSemaphoreGive(s_voice.lock);
        }
    }

    drain_down_queue();
    free(pcm_out);
    if (dec) esp_opus_dec_close(dec);
    xSemaphoreGive(s_voice.done_down);
    for (;;) {
        vTaskSuspend(NULL);
    }
}

static void voice_i2s_task(void *arg) {
    (void)arg;
    const size_t feed_n = (size_t)s_voice.feed_chunksize;  // 256 samples (16 ms)
    int16_t *tx_mono = heap_caps_calloc(feed_n, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    int16_t *tx_stereo = heap_caps_calloc(feed_n * 2, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    int16_t *rx_tdm = heap_caps_calloc(feed_n * 4, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    int16_t *afe_in = heap_caps_calloc(feed_n * 3, sizeof(int16_t), MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);

    if (tx_mono && tx_stereo && rx_tdm && afe_in) {
        ESP_ERROR_CHECK(i2s_channel_enable(s_tx_chan));
        ESP_ERROR_CHECK(i2s_channel_enable(s_rx_chan));

        // Configure codecs: RX active, TX DAC configured (muted + PA_CTRL=0 until playback starts)
        configure_codec_gains(s_voice.volume_db, s_voice.mic_gain_db, s_voice.ref_gain_db, false);
        esp_codec_dev_sample_info_t tx_fs = {
            .bits_per_sample = 16,
            .channel = 2,
            .channel_mask = 0,
            .sample_rate = AEC_AUDIO_SAMPLE_RATE,
            .mclk_multiple = AUDIO_MCLK_MULT,
        };
        s_es8311_if->set_fs(s_es8311_if, &tx_fs);
        s_es8311_if->enable(s_es8311_if, true);
        s_es8311_if->set_vol(s_es8311_if, s_voice.volume_db);
        s_es8311_if->mute(s_es8311_if, true);
        gpio_set_level(AUDIO_PA_PIN, 0);
        s_voice.pa_enabled = false;

        // Pre-fill 2 silent TX chunks (512 samples = VOICE_DMA_LAG_SAMPLES) to anchor DMA timing
        size_t bw = 0;
        memset(tx_stereo, 0, feed_n * 2 * sizeof(int16_t));
        i2s_channel_write(s_tx_chan, tx_stereo, feed_n * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(100));
        i2s_channel_write(s_tx_chan, tx_stereo, feed_n * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(100));

        int64_t last_spk_lvl_ms = 0;
        uint8_t last_spk_lvl = 255;

        while (!s_voice.stop_req) {
            bool want_pa = false;
            bool force_pa_off = false;
            bool emit_progress = false;
            bool emit_done = false;
            uint32_t cb_stream_id = 0;
            uint32_t cb_played = 0;
            uint32_t cb_underruns = 0;

            memset(tx_mono, 0, feed_n * sizeof(int16_t));

            xSemaphoreTake(s_voice.lock, portMAX_DELAY);
            if (s_voice.force_pa_off) {
                force_pa_off = true;
                s_voice.force_pa_off = false;
            }
            if (!s_voice.muted && s_voice.stream_active) {
                const uint32_t avail = ring_count_locked();
                const int64_t now_ms = esp_timer_get_time() / 1000;
                if (!s_voice.stream_playout_started) {
                    const bool prebuf_ok = (avail >= VOICE_PREBUF_SAMPLES) ||
                                           (s_voice.stream_eos_received && avail > 0) ||
                                           (avail > 0 && s_voice.stream_first_pkt_ms > 0 &&
                                            (now_ms - s_voice.stream_first_pkt_ms) >= 120);
                    if (prebuf_ok) {
                        s_voice.stream_playout_started = true;
                    }
                }

                if (s_voice.stream_playout_started) {
                    want_pa = true;
                    s_voice.silent_chunks_since_audio = 0;
                    if (avail > 0) {
                        const uint32_t popped = ring_pop_locked(tx_mono, (uint32_t)feed_n);
                        s_voice.stream_fed_dma_samples += popped;
                        if (popped < (uint32_t)feed_n && !s_voice.stream_eos_received) {
                            s_voice.stream_underruns++;
                            s_voice.stats.tx_underruns++;
                        } else if (popped < (uint32_t)feed_n && s_voice.stream_eos_received) {
                            s_voice.stream_drain_zeros += (uint32_t)feed_n - popped;
                        }
                    } else if (s_voice.stream_eos_received) {
                        s_voice.stream_drain_zeros += (uint32_t)feed_n;
                    } else {
                        // Jitter underrun while waiting for more packets
                        s_voice.stream_underruns++;
                        s_voice.stats.tx_underruns++;
                    }
                }
            } else {
                s_voice.silent_chunks_since_audio++;
            }
            xSemaphoreGive(s_voice.lock);

            if (force_pa_off) {
                voice_set_pa(false);
            } else if (want_pa) {
                voice_set_pa(true);
            } else if (s_voice.silent_chunks_since_audio >= VOICE_PA_IDLE_CHUNKS) {
                voice_set_pa(false);
            }

            for (size_t i = 0; i < feed_n; ++i) {
                tx_stereo[i * 2] = tx_mono[i];
                tx_stereo[i * 2 + 1] = tx_mono[i];
            }

            // Compute live speaker envelope (0..100) for synchronized speaking face animations
            if (s_voice.cbs.on_spk_level) {
                uint8_t spk_lvl = 0;
                if (want_pa) {
                    uint64_t sq = 0;
                    for (size_t i = 0; i < feed_n; ++i) {
                        const int32_t v = (int32_t)tx_mono[i];
                        sq += (uint64_t)(v * v);
                    }
                    const float rms = sqrtf((float)sq / (float)feed_n);
                    int lvl = (int)(rms / 45.0f);  // ~4500 RMS -> 100%
                    if (lvl < 0) lvl = 0;
                    if (lvl > 100) lvl = 100;
                    spk_lvl = (uint8_t)lvl;
                }
                const int64_t now_spk_ms = esp_timer_get_time() / 1000;
                if ((spk_lvl == 0 && last_spk_lvl != 0) ||
                    (now_spk_ms - last_spk_lvl_ms >= 64 && spk_lvl != last_spk_lvl)) {
                    last_spk_lvl = spk_lvl;
                    last_spk_lvl_ms = now_spk_ms;
                    s_voice.cbs.on_spk_level(spk_lvl, s_voice.cbs.ctx);
                }
            }

            size_t br = 0;
            if (i2s_channel_write(s_tx_chan, tx_stereo, feed_n * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(100)) != ESP_OK ||
                bw != feed_n * 2 * sizeof(int16_t)) {
                s_voice.stats.tx_underruns++;
            }

            // Update accurate I2S-clocked played_samples AFTER DMA write completes!
            xSemaphoreTake(s_voice.lock, portMAX_DELAY);
            if (!s_voice.muted && s_voice.stream_active && s_voice.stream_playout_started) {
                const uint32_t total_clocked = s_voice.stream_fed_dma_samples + s_voice.stream_drain_zeros;
                uint32_t played = 0;
                if (total_clocked > VOICE_DMA_LAG_SAMPLES) {
                    played = total_clocked - VOICE_DMA_LAG_SAMPLES;
                    if (played > s_voice.stream_fed_dma_samples) {
                        played = s_voice.stream_fed_dma_samples;
                    }
                }
                s_voice.stream_played_samples = played;
                s_voice.stats.playback_played_samples = played;

                if (s_voice.stream_eos_received && ring_count_locked() == 0 &&
                    s_voice.stream_drain_zeros >= VOICE_DMA_LAG_SAMPLES) {
                    // Entire stream has genuinely played out through ES8311 DAC!
                    cb_stream_id = s_voice.active_stream_id;
                    cb_played = s_voice.stream_fed_dma_samples;
                    cb_underruns = s_voice.stream_underruns;
                    s_voice.stream_played_samples = cb_played;
                    s_voice.stats.playback_played_samples = cb_played;
                    mark_stream_closed_locked(cb_stream_id);
                    s_voice.stream_active = false;
                    s_voice.stream_playout_started = false;
                    s_voice.active_stream_id = 0;
                    s_voice.stats.active_stream_id = 0;
                    emit_done = true;
                } else if (played >= s_voice.last_progress_reported + 2400u) {
                    // Report progress roughly every ~150 ms
                    s_voice.last_progress_reported = played;
                    cb_stream_id = s_voice.active_stream_id;
                    cb_played = played;
                    cb_underruns = s_voice.stream_underruns;
                    emit_progress = true;
                }
            } else if (!s_voice.muted && s_voice.stream_active && s_voice.stream_eos_received &&
                       ring_count_locked() == 0 && s_voice.stream_enqueued_samples == 0) {
                // Edge case: 0-length stream ended cleanly
                cb_stream_id = s_voice.active_stream_id;
                cb_played = 0;
                cb_underruns = 0;
                mark_stream_closed_locked(cb_stream_id);
                s_voice.stream_active = false;
                s_voice.active_stream_id = 0;
                s_voice.stats.active_stream_id = 0;
                emit_done = true;
            }
            xSemaphoreGive(s_voice.lock);

            if (emit_progress && s_voice.cbs.on_playback_progress) {
                s_voice.cbs.on_playback_progress(cb_stream_id, cb_played, cb_underruns, s_voice.cbs.ctx);
            }
            if (emit_done && s_voice.cbs.on_playback_done) {
                s_voice.cbs.on_playback_done(cb_stream_id, cb_played, cb_underruns, s_voice.cbs.ctx);
            }

            if (i2s_channel_read(s_rx_chan, rx_tdm, feed_n * 4 * sizeof(int16_t), &br, pdMS_TO_TICKS(100)) != ESP_OK ||
                br != feed_n * 4 * sizeof(int16_t)) {
                s_voice.stats.rx_overruns++;
                continue;
            }

            if (!s_voice.muted && s_voice.afe_iface && s_voice.afe_data) {
                for (size_t i = 0; i < feed_n; ++i) {
                    afe_in[i * 3 + 0] = rx_tdm[i * 4 + s_slot_mic1];
                    afe_in[i * 3 + 1] = rx_tdm[i * 4 + s_slot_mic2];
                    afe_in[i * 3 + 2] = rx_tdm[i * 4 + s_slot_ref];
                }
                s_voice.afe_iface->feed(s_voice.afe_data, afe_in);
            }
        }

        // Flush silence and cut PA cleanly before disabling I2S
        memset(tx_stereo, 0, feed_n * 2 * sizeof(int16_t));
        i2s_channel_write(s_tx_chan, tx_stereo, feed_n * 2 * sizeof(int16_t), &bw, pdMS_TO_TICKS(60));
        voice_set_pa(false);
        shutdown_codecs();
        i2s_channel_disable(s_tx_chan);
        i2s_channel_disable(s_rx_chan);
    }

    free(tx_mono);
    free(tx_stereo);
    free(rx_tdm);
    free(afe_in);
    xSemaphoreGive(s_voice.done_i2s);
    vTaskDelete(NULL);
}

static void voice_up_task(void *arg) {
    (void)arg;
    esp_opus_enc_config_t enc_cfg = {
        .sample_rate = AEC_AUDIO_SAMPLE_RATE,
        .channel = 1,
        .bits_per_sample = 16,
        .bitrate = 24000,
        .frame_duration = ESP_OPUS_ENC_FRAME_DURATION_20_MS,
        .application_mode = ESP_OPUS_ENC_APPLICATION_VOIP,
        .complexity = 2,
        .enable_fec = false,
        .enable_dtx = false,
        .enable_vbr = true,
    };
    void *enc = NULL;
    int in_sz = (int)(AEC_AUDIO_FRAME_SAMPLES * sizeof(int16_t));
    int out_sz = 512;
    if (!s_voice.uplink_pcm_debug) {
        if (esp_opus_enc_open(&enc_cfg, sizeof(enc_cfg), &enc) == ESP_AUDIO_ERR_OK && enc) {
            esp_opus_enc_get_frame_size(enc, &in_sz, &out_sz);
        } else {
            ESP_LOGE(TAG, "voice_up_task: esp_opus_enc_open failed, falling back to PCM");
            enc = NULL;
        }
    }

    int16_t accum[AEC_AUDIO_FRAME_SAMPLES * 4];
    size_t accum_len = 0;
    uint8_t *opus_out = heap_caps_malloc((size_t)(out_sz > 640 ? out_sz : 640),
                                         MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    int64_t last_lvl_ms = 0;

    while (!s_voice.stop_req) {
        if (s_voice.muted) {
            accum_len = 0;
            vTaskDelay(pdMS_TO_TICKS(20));
            continue;
        }

        afe_fetch_result_t *res = s_voice.afe_iface->fetch_with_delay(s_voice.afe_data, pdMS_TO_TICKS(60));
        if (!res || res->ret_value == ESP_FAIL || res->data_size <= 0) {
            continue;
        }
        if (s_voice.muted || s_voice.stop_req) {
            accum_len = 0;
            continue;
        }

        const size_t n = (size_t)res->data_size / sizeof(int16_t);
        if (accum_len + n <= (sizeof(accum) / sizeof(accum[0]))) {
            memcpy(accum + accum_len, res->data, n * sizeof(int16_t));
            accum_len += n;
        } else {
            accum_len = 0;
        }

        while (accum_len >= AEC_AUDIO_FRAME_SAMPLES && !s_voice.muted && !s_voice.stop_req) {
            // Compute RMS mic level (0..100) for voice UI wave indicator
            double sq = 0.0;
            for (size_t i = 0; i < AEC_AUDIO_FRAME_SAMPLES; ++i) {
                double v = (double)accum[i];
                sq += v * v;
            }
            const float rms = (float)sqrt(sq / (double)AEC_AUDIO_FRAME_SAMPLES);
            int lvl = (int)(rms / 35.0f);  // ~3500 RMS -> 100%
            if (lvl < 0) lvl = 0;
            if (lvl > 100) lvl = 100;
            s_voice.stats.mic_level_pct = (uint8_t)lvl;
            const int64_t now_ms = esp_timer_get_time() / 1000;
            if (now_ms - last_lvl_ms >= 100) {
                last_lvl_ms = now_ms;
                if (s_voice.cbs.on_mic_level) {
                    s_voice.cbs.on_mic_level((uint8_t)lvl, s_voice.cbs.ctx);
                }
            }

            const uint32_t offset = s_voice.uplink_sample_offset;
            s_voice.uplink_sample_offset += AEC_AUDIO_FRAME_SAMPLES;

            if (s_voice.cbs.on_audio_up) {
                if (enc && opus_out && !s_voice.uplink_pcm_debug) {
                    esp_audio_enc_in_frame_t ein = {
                        .buffer = (uint8_t *)accum,
                        .len = (uint32_t)(AEC_AUDIO_FRAME_SAMPLES * sizeof(int16_t)),
                    };
                    esp_audio_enc_out_frame_t eout = {
                        .buffer = opus_out,
                        .len = (uint32_t)out_sz,
                        .encoded_bytes = 0,
                    };
                    if (esp_opus_enc_process(enc, &ein, &eout) == ESP_AUDIO_ERR_OK &&
                        eout.encoded_bytes > 0) {
                        s_voice.cbs.on_audio_up(AEC_AUDIO_FLAG_OPUS, s_voice.uplink_stream_id,
                                                offset, opus_out, (uint16_t)eout.encoded_bytes,
                                                s_voice.cbs.ctx);
                        s_voice.stats.uplink_packets_sent++;
                    }
                } else {
                    s_voice.cbs.on_audio_up(AEC_AUDIO_FLAG_PCM, s_voice.uplink_stream_id,
                                            offset, (const uint8_t *)accum,
                                            (uint16_t)(AEC_AUDIO_FRAME_SAMPLES * sizeof(int16_t)),
                                            s_voice.cbs.ctx);
                    s_voice.stats.uplink_packets_sent++;
                }
            }

            const size_t rem = accum_len - AEC_AUDIO_FRAME_SAMPLES;
            if (rem > 0) {
                memmove(accum, accum + AEC_AUDIO_FRAME_SAMPLES, rem * sizeof(int16_t));
            }
            accum_len = rem;
        }
    }

    free(opus_out);
    if (enc) esp_opus_enc_close(enc);
    xSemaphoreGive(s_voice.done_up);
    for (;;) {
        vTaskSuspend(NULL);
    }
}

esp_err_t aec_audio_voice_start(const voice_audio_callbacks_t *cbs,
                                bool uplink_pcm_debug,
                                float volume_db,
                                float mic_gain_db,
                                float ref_gain_db,
                                int nlp_level,
                                bool initial_muted) {
    ensure_voice_locks();
    xSemaphoreTake(s_voice_lifecycle_lock, portMAX_DELAY);

    if (aec_audio_init() != ESP_OK) {
        xSemaphoreGive(s_voice_lifecycle_lock);
        return ESP_FAIL;
    }
    if (s_bg_running) aec_audio_bg_stop(NULL, NULL, NULL);
    if (s_voice.running) {
        aec_audio_voice_stop_locked();
    }

    const size_t int_before = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const size_t psram_before = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);

    xSemaphoreTake(s_voice_data_lock, portMAX_DELAY);
    memset(&s_voice, 0, sizeof(s_voice));
    if (cbs) s_voice.cbs = *cbs;
    s_voice.uplink_pcm_debug = uplink_pcm_debug;
    s_voice.volume_db = volume_db;
    s_voice.mic_gain_db = mic_gain_db;
    s_voice.ref_gain_db = ref_gain_db;
    if (nlp_level < AEC_NLP_LEVEL_NORMAL) nlp_level = AEC_NLP_LEVEL_NORMAL;
    if (nlp_level > AEC_NLP_LEVEL_VERYAGGR) nlp_level = AEC_NLP_LEVEL_VERYAGGR;
    s_voice.nlp_level = nlp_level;
    s_voice.muted = initial_muted;
    s_voice.uplink_stream_id = 1;
    s_voice.lock = s_voice_data_lock;
    xSemaphoreGive(s_voice_data_lock);

    s_voice.down_q = xQueueCreate(VOICE_DOWN_Q_DEPTH, sizeof(voice_down_pkt_t));
    s_voice.done_i2s = xSemaphoreCreateBinary();
    s_voice.done_up = xSemaphoreCreateBinary();
    s_voice.done_down = xSemaphoreCreateBinary();
    s_voice.pcm_ring = heap_caps_calloc(VOICE_PCM_RING_SAMPLES, sizeof(int16_t),
                                        MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!s_voice.lock || !s_voice.down_q || !s_voice.done_i2s ||
        !s_voice.done_up || !s_voice.done_down || !s_voice.pcm_ring) {
        aec_audio_voice_stop_locked();
        xSemaphoreGive(s_voice_lifecycle_lock);
        return ESP_ERR_NO_MEM;
    }

    // Create ESP-SR AFE MMR instance (MIC1 + MIC2 + MIC3 hardware loopback reference)
    afe_config_t *afe_cfg = afe_config_init("MMR", NULL, AFE_TYPE_VC, AFE_MODE_HIGH_PERF);
    if (!afe_cfg) {
        aec_audio_voice_stop_locked();
        xSemaphoreGive(s_voice_lifecycle_lock);
        return ESP_FAIL;
    }
    afe_cfg->aec_init = true;
    afe_cfg->aec_mode = AEC_MODE_VOIP_HIGH_PERF;
    afe_cfg->aec_nlp_level = (aec_nlp_level_t)s_voice.nlp_level;
    afe_cfg->se_init = true;
    afe_cfg->ns_init = false;
    afe_cfg->vad_init = false;
    afe_cfg->wakenet_init = false;
    afe_cfg->agc_init = false;
    afe_cfg->memory_alloc_mode = AFE_MEMORY_ALLOC_MORE_PSRAM;
    // Pin ALL real-time audio DSP (I2S + AFE MMR + Opus enc/dec) onto Core 0 so Core 1
    // stays 100% dedicated to smooth 30+ FPS ThorVG vector animation + ST7305 SPI DMA!
    afe_cfg->afe_perferred_core = 0;
    afe_cfg->afe_perferred_priority = 5;

    s_voice.afe_iface = esp_afe_handle_from_config(afe_cfg);
    s_voice.afe_data = s_voice.afe_iface ? s_voice.afe_iface->create_from_config(afe_cfg) : NULL;
    afe_config_free(afe_cfg);
    if (!s_voice.afe_iface || !s_voice.afe_data) {
        ESP_LOGE(TAG, "Failed to create voice AFE MMR instance");
        aec_audio_voice_stop_locked();
        xSemaphoreGive(s_voice_lifecycle_lock);
        return ESP_FAIL;
    }

    s_voice.feed_chunksize = s_voice.afe_iface->get_feed_chunksize(s_voice.afe_data);
    s_voice.fetch_chunksize = s_voice.afe_iface->get_fetch_chunksize(s_voice.afe_data);
    xSemaphoreTake(s_voice_data_lock, portMAX_DELAY);
    s_voice.running = true;
    s_voice.stop_req = false;
    xSemaphoreGive(s_voice_data_lock);

    // Opus encoder requires >= 28 KiB stack on Xtensa (M0 verified: 12 KiB overflows, 28-32 KiB safe!).
    // Pin ALL real-time audio DSP onto Core 0 (zero contention with Core 1 ThorVG animation!).
    // Place voice_up (28 KiB) & voice_down (16 KiB) stacks in 8 MiB Octal PSRAM (neither task touches
    // SPI flash/NVS/LittleFS) — reclaims 44 KiB of internal DRAM!
    BaseType_t ok1 = xTaskCreatePinnedToCore(voice_i2s_task, "voice_i2s", 6144, NULL, 7, NULL, 0);
    BaseType_t ok2 = xTaskCreatePinnedToCoreWithCaps(voice_up_task, "voice_up", 28672, NULL, 5,
                                                     &s_voice.task_up, 0,
                                                     MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    BaseType_t ok3 = xTaskCreatePinnedToCoreWithCaps(voice_down_task, "voice_down", 16384, NULL, 6,
                                                     &s_voice.task_down, 0,
                                                     MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (ok1 != pdPASS || ok2 != pdPASS || ok3 != pdPASS) {
        ESP_LOGE(TAG, "Failed to spawn voice tasks (%d/%d/%d)", (int)ok1, (int)ok2, (int)ok3);
        s_voice.stop_req = true;
        if (ok1 == pdPASS) xSemaphoreTake(s_voice.done_i2s, pdMS_TO_TICKS(1000));
        if (ok2 == pdPASS) {
            xSemaphoreTake(s_voice.done_up, pdMS_TO_TICKS(1000));
            if (s_voice.task_up) {
                vTaskDeleteWithCaps(s_voice.task_up);
                s_voice.task_up = NULL;
            }
        }
        if (ok3 == pdPASS) {
            xSemaphoreTake(s_voice.done_down, pdMS_TO_TICKS(1000));
            if (s_voice.task_down) {
                vTaskDeleteWithCaps(s_voice.task_down);
                s_voice.task_down = NULL;
            }
        }
        xSemaphoreTake(s_voice_data_lock, portMAX_DELAY);
        s_voice.running = false;
        xSemaphoreGive(s_voice_data_lock);
        aec_audio_voice_stop_locked();
        xSemaphoreGive(s_voice_lifecycle_lock);
        return ESP_ERR_NO_MEM;
    }

    const size_t int_after = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    const size_t psram_after = heap_caps_get_free_size(MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s_voice.stats.running = true;
    s_voice.stats.muted = initial_muted;
    s_voice.stats.uplink_pcm_debug = uplink_pcm_debug;
    s_voice.stats.voice_internal_ram_delta = (int32_t)int_before - (int32_t)int_after;
    s_voice.stats.voice_psram_delta = (int32_t)psram_before - (int32_t)psram_after;

    ESP_LOGI(TAG, "Voice duplex started (MMR, nlp=%d, opus=%s, int_delta=%ld, psram_delta=%ld)",
             s_voice.nlp_level, uplink_pcm_debug ? "pcm_dbg" : "opus",
             (long)s_voice.stats.voice_internal_ram_delta,
             (long)s_voice.stats.voice_psram_delta);
    xSemaphoreGive(s_voice_lifecycle_lock);
    return ESP_OK;
}

void aec_audio_voice_request_fast_stop(void) {
    // Non-blocking emergency stop for physical USB unplug: silences speaker PA & stops stream
    // immediately without racing teardown of queues/tasks owned by s_voice_lifecycle_lock.
    s_voice.stop_req = true;
    s_voice.muted = true;
    s_voice.force_pa_off = true;
    if (s_initialized) {
        gpio_set_level(AUDIO_PA_PIN, 0);
    }
    if (s_voice_data_lock && xSemaphoreTake(s_voice_data_lock, pdMS_TO_TICKS(10)) == pdTRUE) {
        if (s_voice.stream_active) {
            mark_stream_closed_locked(s_voice.active_stream_id);
            ring_clear_locked();
            s_voice.stream_active = false;
            s_voice.stream_playout_started = false;
            s_voice.stream_eos_received = false;
            s_voice.active_stream_id = 0;
            s_voice.stats.active_stream_id = 0;
        }
        xSemaphoreGive(s_voice_data_lock);
    }
}

static void aec_audio_voice_stop_locked(void) {
    if (s_voice.running) {
        s_voice.stop_req = true;
        if (s_voice.done_i2s)  xSemaphoreTake(s_voice.done_i2s, pdMS_TO_TICKS(1500));
        if (s_voice.done_up)   xSemaphoreTake(s_voice.done_up, pdMS_TO_TICKS(1500));
        if (s_voice.done_down) xSemaphoreTake(s_voice.done_down, pdMS_TO_TICKS(1500));
    }
    if (s_voice.task_up) {
        vTaskDeleteWithCaps(s_voice.task_up);
        s_voice.task_up = NULL;
    }
    if (s_voice.task_down) {
        vTaskDeleteWithCaps(s_voice.task_down);
        s_voice.task_down = NULL;
    }

    // Hold persistent s_voice_data_lock while clearing running/down_q/pcm_ring so
    // push_downlink / stream_* can NEVER access freed queue or ring handles!
    QueueHandle_t old_down_q = NULL;
    int16_t *old_ring = NULL;
    if (s_voice_data_lock) xSemaphoreTake(s_voice_data_lock, portMAX_DELAY);
    s_voice.running = false;
    s_voice.stream_active = false;
    s_voice.active_stream_id = 0;
    old_down_q = s_voice.down_q;
    s_voice.down_q = NULL;
    old_ring = s_voice.pcm_ring;
    s_voice.pcm_ring = NULL;
    s_voice.stats.running = false;
    s_voice.stats.pa_enabled = false;
    s_voice.stats.active_stream_id = 0;
    if (s_voice_data_lock) xSemaphoreGive(s_voice_data_lock);

    voice_set_pa(false);
    if (old_down_q) {
        voice_down_pkt_t pkt;
        while (xQueueReceive(old_down_q, &pkt, 0) == pdTRUE) {
            free(pkt.data);
        }
        vQueueDelete(old_down_q);
    }
    if (s_voice.afe_iface && s_voice.afe_data) {
        s_voice.afe_iface->destroy(s_voice.afe_data);
        s_voice.afe_data = NULL;
    }
    free(old_ring);
    if (s_voice.done_i2s)  { vSemaphoreDelete(s_voice.done_i2s);  s_voice.done_i2s = NULL; }
    if (s_voice.done_up)   { vSemaphoreDelete(s_voice.done_up);   s_voice.done_up = NULL; }
    if (s_voice.done_down) { vSemaphoreDelete(s_voice.done_down); s_voice.done_down = NULL; }
    // Note: s_voice_data_lock (s_voice.lock) is statically allocated & persistent — never deleted!
}

void aec_audio_voice_stop(void) {
    ensure_voice_locks();
    xSemaphoreTake(s_voice_lifecycle_lock, portMAX_DELAY);
    aec_audio_voice_stop_locked();
    xSemaphoreGive(s_voice_lifecycle_lock);
}

bool aec_audio_voice_is_running(void) {
    return s_voice.running;
}

void aec_audio_voice_set_muted(bool muted) {
    s_voice.muted = muted;
    s_voice.stats.muted = muted;
    if (muted && s_voice.running && s_voice.lock) {
        aec_audio_voice_stream_stop(0, "muted");
    }
}

bool aec_audio_voice_stream_start(uint32_t stream_id) {
    if (!s_voice_data_lock || stream_id == 0) return false;
    xSemaphoreTake(s_voice_data_lock, portMAX_DELAY);
    if (!s_voice.running || s_voice.muted || is_stream_closed_locked(stream_id)) {
        xSemaphoreGive(s_voice_data_lock);
        return false;
    }
    if (s_voice.stream_active && s_voice.active_stream_id != stream_id) {
        mark_stream_closed_locked(s_voice.active_stream_id);
    }
    ring_clear_locked();
    s_voice.active_stream_id = stream_id;
    s_voice.stream_active = true;
    s_voice.stream_playout_started = false;
    s_voice.stream_eos_received = false;
    s_voice.stream_first_pkt_ms = 0;
    s_voice.stream_enqueued_samples = 0;
    s_voice.stream_fed_dma_samples = 0;
    s_voice.stream_drain_zeros = 0;
    s_voice.stream_played_samples = 0;
    s_voice.stream_underruns = 0;
    s_voice.last_progress_reported = 0;
    s_voice.stats.active_stream_id = stream_id;
    s_voice.stats.playback_played_samples = 0;
    xSemaphoreGive(s_voice_data_lock);
    return true;
}

bool aec_audio_voice_push_downlink(uint8_t flags, const uint8_t *payload, uint16_t len) {
    if (!s_voice_data_lock || !payload || len < 8) {
        return false;
    }
    const uint32_t stream_id = (uint32_t)payload[0] |
                               ((uint32_t)payload[1] << 8) |
                               ((uint32_t)payload[2] << 16) |
                               ((uint32_t)payload[3] << 24);
    const uint32_t sample_offset = (uint32_t)payload[4] |
                                   ((uint32_t)payload[5] << 8) |
                                   ((uint32_t)payload[6] << 16) |
                                   ((uint32_t)payload[7] << 24);
    const uint16_t audio_len = (uint16_t)(len - 8u);
    if (audio_len == 0) return false;

    uint8_t *copy = heap_caps_malloc(audio_len, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!copy) copy = malloc(audio_len);
    if (!copy) return false;
    memcpy(copy, payload + 8, audio_len);

    bool queued = false;
    xSemaphoreTake(s_voice_data_lock, portMAX_DELAY);
    const bool accept = (s_voice.running && s_voice.down_q != NULL &&
                         !s_voice.muted && s_voice.stream_active &&
                         stream_id == s_voice.active_stream_id &&
                         !is_stream_closed_locked(stream_id));
    if (accept) {
        voice_down_pkt_t pkt = {
            .flags = flags,
            .stream_id = stream_id,
            .sample_offset = sample_offset,
            .len = audio_len,
            .data = copy,
        };
        if (xQueueSend(s_voice.down_q, &pkt, 0) == pdTRUE) {
            queued = true;
        } else {
            s_voice.stats.tx_underruns++;
        }
    } else if (s_voice.running) {
        s_voice.stats.late_packets_dropped++;
    }
    xSemaphoreGive(s_voice_data_lock);

    if (!queued) {
        free(copy);
        return false;
    }
    return true;
}

void aec_audio_voice_stream_end(uint32_t stream_id) {
    if (!s_voice_data_lock) return;
    xSemaphoreTake(s_voice_data_lock, portMAX_DELAY);
    if (s_voice.running && s_voice.stream_active && (stream_id == 0 || stream_id == s_voice.active_stream_id)) {
        s_voice.stream_eos_received = true;
    }
    xSemaphoreGive(s_voice_data_lock);
}

void aec_audio_voice_stream_stop(uint32_t stream_id, const char *reason) {
    if (!s_voice_data_lock) return;
    bool did_stop = false;
    uint32_t stopped_id = 0;
    uint32_t played_samples = 0;
    void (*cb)(uint32_t, uint32_t, const char *, void *) = NULL;
    void *cb_ctx = NULL;

    xSemaphoreTake(s_voice_data_lock, portMAX_DELAY);
    if (s_voice.running) {
        if (stream_id != 0) {
            mark_stream_closed_locked(stream_id);
        }
        if (s_voice.stream_active && (stream_id == 0 || stream_id == s_voice.active_stream_id)) {
            stopped_id = s_voice.active_stream_id;
            played_samples = s_voice.stream_played_samples;
            mark_stream_closed_locked(stopped_id);
            ring_clear_locked();
            drain_down_queue();
            s_voice.stream_active = false;
            s_voice.stream_playout_started = false;
            s_voice.stream_eos_received = false;
            s_voice.active_stream_id = 0;
            s_voice.stats.active_stream_id = 0;
            s_voice.force_pa_off = true;
            cb = s_voice.cbs.on_playback_stopped;
            cb_ctx = s_voice.cbs.ctx;
            did_stop = true;
        }
    }
    xSemaphoreGive(s_voice_data_lock);

    if (did_stop && cb) {
        cb(stopped_id, played_samples, reason ? reason : "stopped", cb_ctx);
    }
}

void aec_audio_voice_get_stats(voice_audio_stats_t *out) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    if (s_voice.lock) {
        xSemaphoreTake(s_voice.lock, portMAX_DELAY);
        *out = s_voice.stats;
        xSemaphoreGive(s_voice.lock);
    } else {
        *out = s_voice.stats;
    }
}
