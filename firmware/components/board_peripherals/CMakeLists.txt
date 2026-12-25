idf_component_register(
    SRCS "button_fsm.c" "board_peripherals.c"
    INCLUDE_DIRS "include"
    REQUIRES esp_driver_gpio esp_driver_i2c esp_timer
)
