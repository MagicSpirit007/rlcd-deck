cmake_minimum_required(VERSION 3.16)
include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(rlcd_deck)

# Workaround for upstream lvgl 9.5.0 ThorVG tvgCompressor.cpp (unsigned char < 0)
# failing under ESP-IDF 6.1 GCC 15.2 -Werror=type-limits on Xtensa.
idf_component_get_property(lvgl_lib lvgl__lvgl COMPONENT_LIB)
if(TARGET ${lvgl_lib})
    target_compile_options(${lvgl_lib} PRIVATE -Wno-error=type-limits -Wno-type-limits)
endif()
