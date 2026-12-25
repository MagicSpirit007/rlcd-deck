idf_component_register(
    SRCS "aec_audio.c"
    INCLUDE_DIRS "include"
    REQUIRES
        esp_driver_i2s
        esp_driver_gpio
        esp_timer
        board_peripherals
        espressif__esp_codec_dev
        espressif__esp-sr
        espressif__esp_audio_codec
)
