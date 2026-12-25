idf_component_register(
    SRCS "local_ui.c" "fonts/rlcd_font_cjk_16.c"
    INCLUDE_DIRS "include"
    REQUIRES
        lvgl__lvgl
        st7305_panel
        skill_cache
        bot_emotion
        cjson
        nvs_flash
        esp_timer
)
