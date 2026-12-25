idf_component_register(
    SRCS "skill_cache.c"
    INCLUDE_DIRS "include"
    REQUIRES joltwallet__littlefs esp_partition cjson link_protocol
)
