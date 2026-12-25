idf_component_register(
    SRCS
        "rlcd_bot_emotion.cpp"
        "upstream/src/engine/math.cpp"
        "upstream/src/engine/types.cpp"
        "upstream/src/engine/resolver.cpp"
        "upstream/src/engine/recording_renderer.cpp"
        "upstream/src/engine/tables.cpp"
        "upstream/src/engine/pose.cpp"
        "upstream/src/engine/tricks.cpp"
        "upstream/src/engine/geometry.cpp"
        "upstream/src/engine/fx.cpp"
        "upstream/src/engine/engine.cpp"
    INCLUDE_DIRS
        "include"
    PRIV_INCLUDE_DIRS
        "upstream/include"
        "upstream/generated"
        "upstream/src/engine"
    REQUIRES
        lvgl__lvgl
        st7305_panel
        esp_timer
)

target_compile_features(${COMPONENT_LIB} PUBLIC cxx_std_17)
target_compile_options(${COMPONENT_LIB} PRIVATE -Wno-missing-field-initializers)
