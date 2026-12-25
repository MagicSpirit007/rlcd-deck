#include "usb_link.h"

#include <stdlib.h>
#include <string.h>
#include "driver/usb_serial_jtag.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/semphr.h"
#include "freertos/task.h"

#define TAG "usb_link"

#define USB_RX_RING_BYTES    32768
#define USB_TX_RING_BYTES    16384
#define PARSER_BUF_BYTES     (PROTO_V1_MAX_FRAME_SIZE + 4096)

typedef struct {
    uint8_t *wire;
    size_t len;
} tx_item_t;

static QueueHandle_t s_tx_q_high = NULL;
static QueueHandle_t s_tx_q_norm = NULL;
static QueueHandle_t s_tx_q_low = NULL;
static SemaphoreHandle_t s_tx_notify = NULL;
static SemaphoreHandle_t s_seq_lock = NULL;

static uint16_t s_seq_by_ch[8] = {0};
static proto_parser_t s_parser;
static uint8_t *s_parser_buf = NULL;

static uint32_t s_tx_frames_sent = 0;
static uint32_t s_tx_frames_dropped = 0;
static uint32_t s_tx_bytes_sent = 0;
static uint32_t s_rx_bytes_total = 0;

static void drain_queue_items(QueueHandle_t q) {
    tx_item_t item;
    while (xQueueReceive(q, &item, 0) == pdTRUE) {
        free(item.wire);
    }
}

static bool pop_next_tx_item(tx_item_t *out) {
    if (xQueueReceive(s_tx_q_high, out, 0) == pdTRUE) return true;
    if (xQueueReceive(s_tx_q_norm, out, 0) == pdTRUE) return true;
    if (xQueueReceive(s_tx_q_low, out, 0) == pdTRUE) return true;
    return false;
}

static void usb_tx_task(void *arg) {
    (void)arg;
    tx_item_t item;
    while (true) {
        if (!pop_next_tx_item(&item)) {
            xSemaphoreTake(s_tx_notify, pdMS_TO_TICKS(50));
            continue;
        }
        // Always write one complete frame contiguously (single writer invariant)
        size_t sent = 0;
        int stall_rounds = 0;
        while (sent < item.len) {
            const int written = usb_serial_jtag_write_bytes(
                item.wire + sent, item.len - sent, pdMS_TO_TICKS(20));
            if (written > 0) {
                sent += (size_t)written;
                stall_rounds = 0;
            } else {
                // Host not reading (e.g. disconnected) — bound stall time
                if (++stall_rounds >= 5) {
                    s_tx_frames_dropped++;
                    break;
                }
            }
        }
        if (sent == item.len) {
            s_tx_frames_sent++;
            s_tx_bytes_sent += (uint32_t)sent;
        }
        free(item.wire);
    }
}

static void usb_rx_task(void *arg) {
    (void)arg;
    uint8_t *rx_tmp = heap_caps_malloc(4096, MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
    if (!rx_tmp) {
        ESP_LOGE(TAG, "Failed to allocate USB RX chunk buffer");
        vTaskDelete(NULL);
        return;
    }

    while (true) {
        const int n = usb_serial_jtag_read_bytes(rx_tmp, 4096, pdMS_TO_TICKS(20));
        const int64_t now_ms = esp_timer_get_time() / 1000;
        if (n > 0) {
            s_rx_bytes_total += (uint32_t)n;
            proto_parser_feed(&s_parser, rx_tmp, (size_t)n, now_ms);
        } else {
            proto_parser_tick_timeout(&s_parser, now_ms);
        }
    }
}

esp_err_t usb_link_init(proto_frame_cb_t rx_cb, void *rx_ctx) {
    usb_serial_jtag_driver_config_t cfg = {
        .rx_buffer_size = USB_RX_RING_BYTES,
        .tx_buffer_size = USB_TX_RING_BYTES,
    };
    ESP_ERROR_CHECK(usb_serial_jtag_driver_install(&cfg));

    s_parser_buf = heap_caps_malloc(PARSER_BUF_BYTES, MALLOC_CAP_8BIT);
    if (!s_parser_buf) {
        return ESP_ERR_NO_MEM;
    }
    proto_parser_init(&s_parser, s_parser_buf, PARSER_BUF_BYTES, 500, rx_cb, rx_ctx);

    s_tx_q_high = xQueueCreate(16, sizeof(tx_item_t));
    s_tx_q_norm = xQueueCreate(32, sizeof(tx_item_t));
    s_tx_q_low  = xQueueCreate(16, sizeof(tx_item_t));
    s_tx_notify = xSemaphoreCreateBinary();
    s_seq_lock  = xSemaphoreCreateMutex();

    if (!s_tx_q_high || !s_tx_q_norm || !s_tx_q_low || !s_tx_notify || !s_seq_lock) {
        return ESP_ERR_NO_MEM;
    }

    BaseType_t ok1 = xTaskCreatePinnedToCore(usb_rx_task, "usb_rx", 8192, NULL, 7, NULL, 0);
    BaseType_t ok2 = xTaskCreatePinnedToCore(usb_tx_task, "usb_tx", 4096, NULL, 6, NULL, 0);
    return (ok1 == pdPASS && ok2 == pdPASS) ? ESP_OK : ESP_ERR_NO_MEM;
}

bool usb_link_send_frame(uint8_t channel, uint8_t flags,
                         const uint8_t *payload, uint16_t len,
                         usb_tx_prio_t prio) {
    if (!s_seq_lock || channel >= 8) return false;
    if (!proto_validate_header(PROTO_V1_VERSION, channel, flags, len)) return false;

    const size_t total = (size_t)len + PROTO_V1_OVERHEAD;
    uint8_t *wire = malloc(total);
    if (!wire) {
        s_tx_frames_dropped++;
        return false;
    }

    xSemaphoreTake(s_seq_lock, portMAX_DELAY);
    const uint16_t seq = s_seq_by_ch[channel]++;
    xSemaphoreGive(s_seq_lock);

    const size_t enc = proto_encode_frame(wire, total, channel, flags, seq, payload, len);
    if (enc == 0) {
        free(wire);
        return false;
    }

    QueueHandle_t q = (prio == USB_TX_PRIO_HIGH) ? s_tx_q_high :
                      (prio == USB_TX_PRIO_NORMAL) ? s_tx_q_norm : s_tx_q_low;
    tx_item_t item = { .wire = wire, .len = enc };
    if (xQueueSend(q, &item, 0) != pdTRUE) {
        free(wire);
        s_tx_frames_dropped++;
        return false;
    }
    xSemaphoreGive(s_tx_notify);
    return true;
}

bool usb_link_send_json(uint8_t channel, const char *json_str, usb_tx_prio_t prio) {
    if (!json_str) return false;
    const size_t len = strlen(json_str);
    if (len > UINT16_MAX) return false;
    return usb_link_send_frame(channel, 0, (const uint8_t *)json_str, (uint16_t)len, prio);
}

bool usb_link_send_log(const char *text) {
    if (!text) return false;
    size_t len = strlen(text);
    if (len > PROTO_V1_MAX_LOG_LEN) len = PROTO_V1_MAX_LOG_LEN;
    return usb_link_send_frame(PROTO_CH_LOG_TEXT, 0, (const uint8_t *)text, (uint16_t)len, USB_TX_PRIO_LOW);
}

void usb_link_reset_session(void) {
    if (s_tx_q_high) drain_queue_items(s_tx_q_high);
    if (s_tx_q_norm) drain_queue_items(s_tx_q_norm);
    if (s_tx_q_low)  drain_queue_items(s_tx_q_low);
    if (s_seq_lock) {
        xSemaphoreTake(s_seq_lock, portMAX_DELAY);
        memset(s_seq_by_ch, 0, sizeof(s_seq_by_ch));
        xSemaphoreGive(s_seq_lock);
    }
}

void usb_link_get_stats(usb_link_stats_t *out) {
    if (!out) return;
    out->tx_frames_sent = s_tx_frames_sent;
    out->tx_frames_dropped = s_tx_frames_dropped;
    out->tx_bytes_sent = s_tx_bytes_sent;
    out->rx_bytes_total = s_rx_bytes_total;
    out->parser = s_parser.stats;
}

bool usb_link_is_connected(void) {
    return usb_serial_jtag_is_connected();
}
