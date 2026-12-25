idf_component_register(
    SRCS "main.c"
    INCLUDE_DIRS "."
    REQUIRES
        nvs_flash
        esp_hw_support
        esp_timer
        mbedtls
        cjson
        link_protocol
        st7305_panel
        board_peripherals
        aec_audio
        skill_cache
        bot_emotion
        local_ui
)
