#include "sim.hpp"

#include <cstring>

namespace expression {
namespace sim {

namespace {

struct Playlist {
    int n;
    int idx[6];
};

constexpr Playlist kPlay[kLegacyStateCount] = {
    {3, {13, 22, 4}},    {1, {13}},          {2, {0, 8}},        {3, {10, 1, 19}},
    {5, {8, 16, 14, 17, 5}}, {6, {15, 9, 3, 20, 12, 18}}, {4, {7, 16, 11, 10}},
    {5, {2, 17, 21, 3, 11}}, {2, {3, 21}},    {3, {14, 5, 23}},   {2, {7, 16}},
    {3, {4, 22, 13}},    {4, {2, 11, 17, 19}}, {4, {3, 21, 0, 15}}, {3, {14, 5, 8}},
    {3, {4, 22, 0}},     {3, {15, 8, 2}},     {3, {0, 24, 13}},   {3, {4, 13, 22}},
    {3, {2, 11, 17}},    {2, {3, 21}},        {4, {2, 17, 11, 8}}, {3, {2, 8, 17}},
    {2, {0, 8}},         {2, {0, 8}},         {2, {0, 8}},        {2, {3, 0}},
    {2, {0, 8}},         {2, {0, 8}},         {3, {10, 1, 19}},   {2, {15, 9}},
    {2, {0, 8}},         {3, {19, 0, 8}},     {3, {15, 9, 8}},    {3, {3, 21, 0}},
    {2, {3, 21}},        {3, {3, 15, 0}},     {2, {2, 17}},       {2, {13, 22}},
};

constexpr double kHold[kLegacyStateCount][2] = {
    {6000, 10000}, {800, 800}, {9000, 16000}, {2800, 5000}, {2000, 3600}, {1000, 1800},
    {1800, 3200}, {1100, 2000}, {2500, 4000}, {2600, 4500}, {2200, 3800}, {4000, 8000},
    {2500, 4500}, {1800, 3200}, {2200, 3800}, {3500, 6000}, {3500, 6000}, {3000, 5500},
    {4000, 7000}, {1200, 2400}, {900, 1800}, {1500, 3000}, {1400, 2600}, {4000, 8000},
    {4000, 8000}, {4000, 8000}, {1200, 1200}, {5000, 9000}, {6000, 10000}, {4000, 8000},
    {4000, 8000}, {4000, 8000}, {4000, 8000}, {4000, 8000}, {1500, 2600}, {2000, 3600},
    {1600, 3000}, {3000, 6000}, {6000, 9000},
};

constexpr double kBlink[kLegacyStateCount][2] = {
    {-1, -1}, {-1, -1}, {6000, 14000}, {3000, 7000}, {3500, 7000}, {1600, 4000},
    {2800, 5500}, {2000, 4000}, {1800, 3500}, {4500, 8000}, {3500, 7000}, {-1, -1},
    {2500, 5000}, {2500, 5500}, {2800, 5500}, {4000, 8000}, {3500, 7000}, {3000, 6000},
    {4000, 8000}, {2500, 5000}, {1200, 3000}, {2000, 4500}, {2200, 4500}, {-1, -1},
    {-1, -1}, {-1, -1}, {-1, -1}, {4000, 8000}, {-1, -1}, {-1, -1},
    {-1, -1}, {-1, -1}, {-1, -1}, {-1, -1}, {2000, 4000}, {-1, -1},
    {2200, 4500}, {-1, -1}, {-1, -1},
};

double shape_zoom(std::string_view name) {
    if (name == "blob") return 0.92;
    if (name == "pebble") return 0.96;
    if (name == "squircle") return 0.84;
    if (name == "tablet") return 1;
    if (name == "wedge") return 0.94;
    if (name == "hex") return 0.94;
    if (name == "cloud") return 1;
    if (name == "teardrop") return 1;
    return 1;
}

} // namespace

const int* eye_playlist(LegacyState s, int& n) {
    const int i = static_cast<int>(s);
    n = kPlay[i].n;
    return kPlay[i].idx;
}

void eye_hold_ms(LegacyState s, double& lo, double& hi) {
    const int i = static_cast<int>(s);
    lo = kHold[i][0];
    hi = kHold[i][1];
}

bool blink_ms(LegacyState s, double& lo, double& hi) {
    const int i = static_cast<int>(s);
    if (kBlink[i][0] < 0) return false;
    lo = kBlink[i][0];
    hi = kBlink[i][1];
    return true;
}

bool is_v_t(LegacyState s) {
    return s == LegacyState::Happy || s == LegacyState::Excited || s == LegacyState::Proud;
}
bool is_b_t(LegacyState s) { return s == LegacyState::Playful; }
bool is_wink_state(LegacyState s) {
    return s == LegacyState::Idle || s == LegacyState::Happy || s == LegacyState::Excited ||
           s == LegacyState::Curious || s == LegacyState::Playful;
}

double pose_scale_of(const char* shape_name) {
    return shape_zoom(shape_name) * (259.0 / 229.0);
}

double shape_eye_scale(const char* shape_name) {
    return 0.92 / shape_zoom(shape_name);
}

double overlay_view_zoom(const char* kind, double scale) {
    if (kind == nullptr) return 1;
    double z = 1;
    if (std::strcmp(kind, "dots") == 0) z = 1.5;
    else if (std::strcmp(kind, "orbit") == 0) z = 1.14;
    else if (std::strcmp(kind, "radar") == 0) z = 1.14;
    else if (std::strcmp(kind, "progress") == 0) z = 1.32;
    else if (std::strcmp(kind, "gather") == 0) z = 1.15;
    else if (std::strcmp(kind, "wave") == 0) z = 1.42;
    else if (std::strcmp(kind, "send") == 0) z = 1.12;
    else if (std::strcmp(kind, "receive") == 0) z = 1.12;
    else if (std::strcmp(kind, "dock") == 0) z = 1.3;
    else if (std::strcmp(kind, "ball") == 0) z = 1.22;
    else if (std::strcmp(kind, "whirl") == 0) z = 1.45;
    else if (std::strcmp(kind, "pencil") == 0) z = 1.18;
    else if (std::strcmp(kind, "bang") == 0) z = 1.28;
    else if (std::strcmp(kind, "standby") == 0) z = 1.75;
    return std::max(z / std::max(scale, 1.0), 1.0);
}

void queue_blink(std::vector<BlinkKey>& q, double now, Mulberry32& rng) {
    q.push_back({now, 0.05});
    q.push_back({now + 70, 0.05});
    q.push_back({now + 150, 1.08});
    q.push_back({now + 300, 1});
    if (rng.next() < 0.14) {
        q.push_back({now + 370, 0.05});
        q.push_back({now + 480, 1});
    }
}

std::optional<double> consume_blink(std::vector<BlinkKey>& q, double now) {
    std::optional<double> key;
    while (!q.empty() && now >= q.front().at) {
        key = q.front().v;
        q.erase(q.begin());
    }
    return key;
}

} // namespace sim
} // namespace expression
