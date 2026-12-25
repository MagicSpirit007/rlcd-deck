#include "st7305_panel.h"
#include "proto_v1.h"

#include <string.h>
#include "driver/gpio.h"
#include "driver/spi_master.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#define TAG "st7305_panel"

#define RLCD_SPI_HOST   SPI3_HOST
#define RLCD_DC_PIN     GPIO_NUM_5
#define RLCD_TE_PIN     GPIO_NUM_6
#define RLCD_SCK_PIN    GPIO_NUM_11
#define RLCD_MOSI_PIN   GPIO_NUM_12
#define RLCD_CS_PIN     GPIO_NUM_40
#define RLCD_RST_PIN    GPIO_NUM_41

static spi_device_handle_t s_spi_dev = NULL;
static uint8_t *s_dma_tx_buf = NULL;      // 15,000 B internal DMA buffer owned exclusively by display task
static uint8_t *s_staging_buf = NULL;     // 15,000 B staging buffer protected by s_lock
static uint8_t *s_decode_tmp = NULL;      // 15,000 B scratch for PackBits decode before atomic copy to staging

static SemaphoreHandle_t s_lock = NULL;
static SemaphoreHandle_t s_idle_sem = NULL;
static TaskHandle_t s_disp_task = NULL;

static bool s_has_pending = false;
static bool s_dma_busy = false;
static uint16_t s_pending_seq = 0;
static uint32_t s_pending_mode_id = 0;
static uint32_t s_last_crc32 = 0;
static bool s_has_last_crc32 = false;

static st7305_stats_t s_stats = {0};
static st7305_frame_done_cb_t s_done_cb = NULL;
static void *s_done_cb_ctx = NULL;

static void lcd_send_cmd(uint8_t cmd) {
    spi_transaction_t t = {0};
    t.length = 8;
    t.tx_data[0] = cmd;
    t.flags = SPI_TRANS_USE_TXDATA;
    gpio_set_level(RLCD_DC_PIN, 0);
    ESP_ERROR_CHECK(spi_device_polling_transmit(s_spi_dev, &t));
}

static void lcd_send_data(const uint8_t *data, size_t len) {
    if (len == 0) return;
    spi_transaction_t t = {0};
    t.length = len * 8;
    if (len <= 4) {
        memcpy(t.tx_data, data, len);
        t.flags = SPI_TRANS_USE_TXDATA;
    } else {
        t.tx_buffer = data;
    }
    gpio_set_level(RLCD_DC_PIN, 1);
    ESP_ERROR_CHECK(spi_device_polling_transmit(s_spi_dev, &t));
}

static void lcd_send_cmd_data(uint8_t cmd, const uint8_t *data, size_t len) {
    lcd_send_cmd(cmd);
    if (len > 0) {
        lcd_send_data(data, len);
    }
}

static void lcd_send_frame_dma(const uint8_t *dma_buf_15000) {
    static const uint8_t col_win[2] = {0x12, 0x2A};
    static const uint8_t row_win[2] = {0x00, 0xC7};
    lcd_send_cmd_data(0x2A, col_win, sizeof(col_win));
    lcd_send_cmd_data(0x2B, row_win, sizeof(row_win));
    lcd_send_cmd(0x2C);

    spi_transaction_t t = {0};
    t.length = ST7305_FB_BYTES * 8;
    t.tx_buffer = dma_buf_15000;
    gpio_set_level(RLCD_DC_PIN, 1);
    // Interrupt-driven DMA transmit yields CPU during the 15,000 B transfer
    ESP_ERROR_CHECK(spi_device_transmit(s_spi_dev, &t));
}

static void lcd_hw_init(void) {
    // Hardware reset: RST=1 (50ms) -> RST=0 (20ms) -> RST=1 (50ms)
    gpio_set_level(RLCD_RST_PIN, 1);
    vTaskDelay(pdMS_TO_TICKS(50));
    gpio_set_level(RLCD_RST_PIN, 0);
    vTaskDelay(pdMS_TO_TICKS(20));
    gpio_set_level(RLCD_RST_PIN, 1);
    vTaskDelay(pdMS_TO_TICKS(50));

    // ST7305 HPM initialization sequence (AGENTS.md §6.1 & Waveshare high-speed config)
    const uint8_t d6[] = {0x17, 0x02};
    const uint8_t d1[] = {0x01};
    const uint8_t c0[] = {0x11, 0x04};
    const uint8_t c1[] = {0x69, 0x69, 0x69, 0x69};
    const uint8_t c2[] = {0x19, 0x19, 0x19, 0x19};
    const uint8_t c4[] = {0x4B, 0x4B, 0x4B, 0x4B};
    const uint8_t c5[] = {0x19, 0x19, 0x19, 0x19};
    const uint8_t d8[] = {0x80, 0xE9};
    const uint8_t b2[] = {0x02};
    const uint8_t b3[] = {0xE5, 0xF6, 0x05, 0x46, 0x77, 0x77, 0x77, 0x77, 0x76, 0x45};
    const uint8_t b4[] = {0x05, 0x46, 0x77, 0x77, 0x77, 0x77, 0x76, 0x45};
    const uint8_t r62[] = {0x32, 0x03, 0x1F};
    const uint8_t b7[] = {0x13};
    const uint8_t b0[] = {0x64};
    const uint8_t c9[] = {0x00};
    const uint8_t r36[] = {0x48};
    const uint8_t r3a[] = {0x11};
    const uint8_t b9[] = {0x20};
    const uint8_t b8[] = {0x29};
    const uint8_t r2a[] = {0x12, 0x2A};
    const uint8_t r2b[] = {0x00, 0xC7};
    const uint8_t r35[] = {0x00};
    const uint8_t d0[] = {0xFF};

    lcd_send_cmd_data(0xD6, d6, sizeof(d6));
    lcd_send_cmd_data(0xD1, d1, sizeof(d1));
    lcd_send_cmd_data(0xC0, c0, sizeof(c0));
    lcd_send_cmd_data(0xC1, c1, sizeof(c1));
    lcd_send_cmd_data(0xC2, c2, sizeof(c2));
    lcd_send_cmd_data(0xC4, c4, sizeof(c4));
    lcd_send_cmd_data(0xC5, c5, sizeof(c5));
    lcd_send_cmd_data(0xD8, d8, sizeof(d8));
    lcd_send_cmd_data(0xB2, b2, sizeof(b2));
    lcd_send_cmd_data(0xB3, b3, sizeof(b3));
    lcd_send_cmd_data(0xB4, b4, sizeof(b4));
    lcd_send_cmd_data(0x62, r62, sizeof(r62));
    lcd_send_cmd_data(0xB7, b7, sizeof(b7));
    lcd_send_cmd_data(0xB0, b0, sizeof(b0));
    lcd_send_cmd(0x11);  // Sleep Out
    vTaskDelay(pdMS_TO_TICKS(200));
    lcd_send_cmd_data(0xC9, c9, sizeof(c9));
    lcd_send_cmd_data(0x36, r36, sizeof(r36));
    lcd_send_cmd_data(0x3A, r3a, sizeof(r3a));
    lcd_send_cmd_data(0xB9, b9, sizeof(b9));
    lcd_send_cmd_data(0xB8, b8, sizeof(b8));
    lcd_send_cmd(0x21);  // Display Inversion On (0=black, 1=white)
    lcd_send_cmd_data(0x2A, r2a, sizeof(r2a));
    lcd_send_cmd_data(0x2B, r2b, sizeof(r2b));
    lcd_send_cmd_data(0x35, r35, sizeof(r35));  // TE line on
    lcd_send_cmd_data(0xD0, d0, sizeof(d0));
    lcd_send_cmd(0x38);  // HPM high refresh mode
    lcd_send_cmd(0x29);  // Display On

    memset(s_dma_tx_buf, 0xFF, ST7305_FB_BYTES);
    lcd_send_frame_dma(s_dma_tx_buf);
}

static void display_task(void *arg) {
    (void)arg;
    while (true) {
        ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
        while (true) {
            uint16_t seq = 0;
            uint32_t mode_id = 0;
            xSemaphoreTake(s_lock, portMAX_DELAY);
            if (!s_has_pending) {
                s_dma_busy = false;
                xSemaphoreGive(s_idle_sem);
                xSemaphoreGive(s_lock);
                break;
            }
            memcpy(s_dma_tx_buf, s_staging_buf, ST7305_FB_BYTES);
            seq = s_pending_seq;
            mode_id = s_pending_mode_id;
            s_has_pending = false;
            s_dma_busy = true;
            xSemaphoreGive(s_lock);

            const uint32_t crc = proto_crc32_iso_hdlc(s_dma_tx_buf, ST7305_FB_BYTES);
            const int64_t t0 = esp_timer_get_time();
            lcd_send_frame_dma(s_dma_tx_buf);
            const uint32_t spi_us = (uint32_t)(esp_timer_get_time() - t0);

            st7305_stats_t snap;
            xSemaphoreTake(s_lock, portMAX_DELAY);
            s_stats.frames_completed++;
            if (!s_has_last_crc32 || crc != s_last_crc32) {
                s_stats.distinct_frames_completed++;
                s_last_crc32 = crc;
                s_has_last_crc32 = true;
            }
            s_stats.last_spi_us = spi_us;
            if (spi_us > s_stats.max_spi_us) {
                s_stats.max_spi_us = spi_us;
            }
            s_stats.total_spi_us += spi_us;
            snap = s_stats;
            if (!s_has_pending) {
                s_dma_busy = false;
                xSemaphoreGive(s_idle_sem);
            }
            xSemaphoreGive(s_lock);

            if (s_done_cb) {
                s_done_cb(seq, mode_id, spi_us, &snap, s_done_cb_ctx);
            }
        }
    }
}

esp_err_t st7305_panel_init(uint32_t spi_clock_hz, st7305_frame_done_cb_t done_cb, void *cb_ctx) {
    s_done_cb = done_cb;
    s_done_cb_ctx = cb_ctx;

    // 15,000 B internal DMA buffer (exclusively owned by display_task)
    s_dma_tx_buf = heap_caps_malloc(ST7305_FB_BYTES, MALLOC_CAP_DMA | MALLOC_CAP_INTERNAL);
    s_staging_buf = heap_caps_malloc(ST7305_FB_BYTES, MALLOC_CAP_8BIT);
    s_decode_tmp = heap_caps_malloc(ST7305_FB_BYTES, MALLOC_CAP_8BIT);
    if (!s_dma_tx_buf || !s_staging_buf || !s_decode_tmp) {
        ESP_LOGE(TAG, "Failed to allocate ST7305 buffers");
        return ESP_ERR_NO_MEM;
    }

    gpio_config_t out_cfg = {
        .pin_bit_mask = (1ULL << RLCD_DC_PIN) | (1ULL << RLCD_RST_PIN),
        .mode = GPIO_MODE_OUTPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&out_cfg));
    gpio_set_level(RLCD_DC_PIN, 0);
    gpio_set_level(RLCD_RST_PIN, 1);

    gpio_config_t te_cfg = {
        .pin_bit_mask = (1ULL << RLCD_TE_PIN),
        .mode = GPIO_MODE_INPUT,
        .pull_up_en = GPIO_PULLUP_DISABLE,
        .pull_down_en = GPIO_PULLDOWN_DISABLE,
        .intr_type = GPIO_INTR_DISABLE,
    };
    ESP_ERROR_CHECK(gpio_config(&te_cfg));

    spi_bus_config_t buscfg = {
        .mosi_io_num = RLCD_MOSI_PIN,
        .miso_io_num = -1,
        .sclk_io_num = RLCD_SCK_PIN,
        .quadwp_io_num = -1,
        .quadhd_io_num = -1,
        .max_transfer_sz = 16384,  // >= 15,000 B (IDF 6.1 default is 4,092 B)
    };
    ESP_ERROR_CHECK(spi_bus_initialize(RLCD_SPI_HOST, &buscfg, SPI_DMA_CH_AUTO));

    spi_device_interface_config_t devcfg = {
        .mode = 0,
        .clock_speed_hz = (int)spi_clock_hz,
        .spics_io_num = RLCD_CS_PIN,
        .queue_size = 2,
    };
    ESP_ERROR_CHECK(spi_bus_add_device(RLCD_SPI_HOST, &devcfg, &s_spi_dev));

    lcd_hw_init();

    s_lock = xSemaphoreCreateMutex();
    s_idle_sem = xSemaphoreCreateBinary();
    xSemaphoreGive(s_idle_sem);

    // Pin display task to Core 1 (prio 6 > lvgl_ui prio 5) so SPI DMA never waits on Core 0 audio
    BaseType_t ok = xTaskCreatePinnedToCore(display_task, "st7305_disp", 4096, NULL, 6, &s_disp_task, 1);
    if (ok != pdPASS) {
        return ESP_ERR_NO_MEM;
    }

    ESP_LOGI(TAG, "ST7305 initialized at %u Hz, internal DMA buf=%p", (unsigned)spi_clock_hz, s_dma_tx_buf);
    return ESP_OK;
}

bool st7305_panel_submit_raw(const uint8_t *frame15000, uint16_t seq, uint32_t mode_id) {
    if (!frame15000 || !s_lock || !s_disp_task) return false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    if (s_has_pending) {
        s_stats.frames_overwritten++;
    }
    memcpy(s_staging_buf, frame15000, ST7305_FB_BYTES);
    s_pending_seq = seq;
    s_pending_mode_id = mode_id;
    s_has_pending = true;
    s_stats.frames_submitted++;
    xSemaphoreTake(s_idle_sem, 0);
    xSemaphoreGive(s_lock);
    xTaskNotifyGive(s_disp_task);
    return true;
}

bool st7305_panel_submit_packbits(const uint8_t *packed, size_t packed_len, uint16_t seq, uint32_t mode_id) {
    if (!packed || !s_lock || !s_disp_task) return false;
    // Decode into scratch first so corrupt PackBits never clobbers the last good frame
    if (!proto_packbits_decode(packed, packed_len, s_decode_tmp, ST7305_FB_BYTES)) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        s_stats.decode_errors++;
        xSemaphoreGive(s_lock);
        return false;
    }
    return st7305_panel_submit_raw(s_decode_tmp, seq, mode_id);
}

void st7305_panel_flush_and_wait_idle(void) {
    if (!s_lock) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    s_has_pending = false;
    const bool busy = s_dma_busy;
    xSemaphoreGive(s_lock);
    if (busy) {
        xSemaphoreTake(s_idle_sem, portMAX_DELAY);
        xSemaphoreGive(s_idle_sem);
    }
}

void st7305_panel_wait_done(void) {
    if (!s_lock) return;
    while (true) {
        xSemaphoreTake(s_lock, portMAX_DELAY);
        const bool busy = s_dma_busy || s_has_pending;
        xSemaphoreGive(s_lock);
        if (!busy) return;
        xSemaphoreTake(s_idle_sem, pdMS_TO_TICKS(50));
    }
}

void st7305_panel_get_stats(st7305_stats_t *out) {
    if (!out || !s_lock) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    *out = s_stats;
    xSemaphoreGive(s_lock);
}

void st7305_panel_reset_stats(void) {
    if (!s_lock) return;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    memset(&s_stats, 0, sizeof(s_stats));
    s_has_last_crc32 = false;
    xSemaphoreGive(s_lock);
}

static void fill_rect(uint8_t *fb, uint16_t x0, uint16_t y0, uint16_t w, uint16_t h, bool white) {
    for (uint16_t y = y0; y < y0 + h; ++y) {
        for (uint16_t x = x0; x < x0 + w; ++x) {
            st7305_set_pixel_landscape(fb, x, y, white);
        }
    }
}

void st7305_panel_show_calibration_pattern(void) {
    uint8_t *fb = heap_caps_malloc(ST7305_FB_BYTES, MALLOC_CAP_8BIT);
    if (!fb) return;
    memset(fb, 0xFF, ST7305_FB_BYTES);

    fill_rect(fb, 0, 0, 400, 2, false);
    fill_rect(fb, 0, 298, 400, 2, false);
    fill_rect(fb, 0, 0, 2, 300, false);
    fill_rect(fb, 398, 0, 2, 300, false);

    // TL
    fill_rect(fb, 4, 4, 16, 16, false);
    fill_rect(fb, 9, 9, 6, 6, true);
    // TR
    fill_rect(fb, 380, 4, 16, 2, false);
    fill_rect(fb, 380, 18, 16, 2, false);
    fill_rect(fb, 380, 4, 2, 16, false);
    fill_rect(fb, 394, 4, 2, 16, false);
    fill_rect(fb, 387, 11, 2, 2, false);
    // BL
    for (uint16_t dy = 0; dy < 16; ++dy) {
        for (uint16_t dx = 0; dx < 16; ++dx) {
            if (((dx + dy) & 3u) < 2u) {
                st7305_set_pixel_landscape(fb, (uint16_t)(4 + dx), (uint16_t)(280 + dy), false);
            }
        }
    }
    // BR
    fill_rect(fb, 380, 292, 16, 4, false);
    fill_rect(fb, 392, 280, 4, 16, false);

    // Upper vertical stripes
    for (uint16_t x = 32; x < 368; ++x) {
        const bool white = ((x >> 2) & 1u) == 1u;
        for (uint16_t y = 36; y < 96; ++y) {
            st7305_set_pixel_landscape(fb, x, y, white);
        }
    }
    // Middle horizontal stripes
    for (uint16_t y = 112; y < 172; ++y) {
        const bool white = ((y >> 2) & 1u) == 1u;
        for (uint16_t x = 32; x < 368; ++x) {
            st7305_set_pixel_landscape(fb, x, y, white);
        }
    }
    // Lower-left 1px checkerboard
    for (uint16_t y = 188; y < 264; ++y) {
        for (uint16_t x = 32; x < 188; ++x) {
            st7305_set_pixel_landscape(fb, x, y, ((x + y) & 1u) == 0u);
        }
    }
    // Lower-right 2x2 checkerboard + diagonal
    for (uint16_t y = 188; y < 264; ++y) {
        for (uint16_t x = 212; x < 368; ++x) {
            st7305_set_pixel_landscape(fb, x, y, (((x >> 1) + (y >> 1)) & 1u) == 0u);
        }
    }
    for (uint16_t i = 0; i < 76; ++i) {
        st7305_set_pixel_landscape(fb, (uint16_t)(212 + i * 2), (uint16_t)(188 + i), false);
        st7305_set_pixel_landscape(fb, (uint16_t)(212 + i * 2 + 1), (uint16_t)(188 + i), false);
    }

    st7305_panel_submit_raw(fb, 0, 0);
    heap_caps_free(fb);
}
