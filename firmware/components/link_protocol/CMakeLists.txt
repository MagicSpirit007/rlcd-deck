idf_component_register(
    SRCS "proto_v1.c" "usb_link.c"
    INCLUDE_DIRS "include"
    REQUIRES esp_driver_usb_serial_jtag esp_timer
)
