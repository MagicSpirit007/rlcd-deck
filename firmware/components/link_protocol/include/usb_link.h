#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include "esp_err.h"
#include "proto_v1.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef enum {
    USB_TX_PRIO_HIGH = 0,   // stop / heartbeat / emergency
    USB_TX_PRIO_NORMAL = 1, // audio / input / ctrl
    USB_TX_PRIO_LOW = 2,    // frame_done / log
} usb_tx_prio_t;

typedef struct {
    uint32_t tx_frames_sent;
    uint32_t tx_frames_dropped;
    uint32_t tx_bytes_sent;
    uint32_t rx_bytes_total;
    proto_parser_stats_t parser;
} usb_link_stats_t;

esp_err_t usb_link_init(proto_frame_cb_t rx_cb, void *rx_ctx);

/**
 * Enqueues a complete Protocol v1 frame onto the single serialized USB TX queue.
 * Thread-safe. Allocates/copies frame payload into queue item; drops low-priority
 * frames cleanly under congestion without blocking callers.
 */
bool usb_link_send_frame(uint8_t channel, uint8_t flags,
                         const uint8_t *payload, uint16_t len,
                         usb_tx_prio_t prio);

bool usb_link_send_json(uint8_t channel, const char *json_str, usb_tx_prio_t prio);
bool usb_link_send_log(const char *text);

void usb_link_reset_session(void);
void usb_link_get_stats(usb_link_stats_t *out);
bool usb_link_is_connected(void);

#ifdef __cplusplus
}
#endif
