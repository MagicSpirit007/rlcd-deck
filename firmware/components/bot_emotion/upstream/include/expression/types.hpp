#pragma once

#include "expression/math.hpp"

#include <cstdint>
#include <string_view>

namespace expression {

inline constexpr int kLegacyStateCount = 39;
inline constexpr int kFrameBodyPointCapacity = 512;

enum class LegacyState : std::uint8_t {
    Sleeping = 0,
    Waking,
    Idle,
    Listening,
    Thinking,
    Searching,
    Working,
    Excited,
    Surprised,
    Suspicious,
    Angry,
    Drowsy,
    Happy,
    Curious,
    Confused,
    Bored,
    Proud,
    Shy,
    Sad,
    Laughing,
    Scared,
    Playful,
    Celebrate,
    Orbit,
    Radar,
    Progress,
    Spawning,
    Humming,
    Loading,
    Dictating,
    Writing,
    Sending,
    Receiving,
    Uploading,
    Notifying,
    Alerting,
    Dragging,
    Bouncing,
    PoweringDown,
};

enum class SystemState : std::uint8_t {
    Nominal = 0,
    Sleeping,
    Waking,
    PoweringDown,
    Error,
};

enum class CognitiveState : std::uint8_t {
    Idle = 0,
    Listening,
    Capturing,
    Thinking,
    Searching,
    Working,
    Speaking,
};

enum class AffectiveState : std::uint8_t {
    Neutral = 0,
    Curious,
    Happy,
    Sad,
    Excited,
    Surprised,
    Suspicious,
    Angry,
    Drowsy,
    Confused,
    Bored,
    Proud,
    Shy,
    Laughing,
    Scared,
    Playful,
    Celebrate,
    Concerned,
};

enum class ControlMode : std::uint8_t {
    Direct = 0,
    Resolved,
};

// One-shot overlays that are not LegacyState poses.
enum class Effect : std::uint8_t {
    Fireworks = 0, // radial burst confetti particles
    SpinTrail,     // boot: full spinWild, fixed +dir
    Ripple,        // expanding ping rings
    Shake,         // error / reject wiggle + 照れ線 cheek hashes
    Sparkle,       // twinkling stars around the face
    Hearts,        // floating hearts
    Shockwave,     // squash-stretch pop + expanding ring
    Hop,           // four-bounce hop, milder than the playful pose hop
    SpinDown,      // shutdown: full spinWild, reverse dir
    SpinCut,       // first ~0.60 s of spinWild at original speed (truncated, not sped up)
};

inline constexpr int kEffectCount = 10;

struct SpringDump {
    double x = 0;
    double v = 0;
    double t = 0;
};

struct ParticleFrameInfo {
    bool orbit = false;
    double life = 0;
    double ret = 0;
    double lambda = 0;
    double radius = 0;
    int history_count = 0;
    Vec2 trail_start{};
    Vec2 trail_end{};
};

struct FrameInfo {
    std::uint32_t seed = 1;
    std::uint32_t rng_state = 1;
    double now_ms = 0;
    int frame = 0;
    ControlMode mode = ControlMode::Direct;

    LegacyState legacy_state = LegacyState::Idle;
    SystemState system = SystemState::Nominal;
    CognitiveState cognitive = CognitiveState::Idle;
    AffectiveState affective = AffectiveState::Neutral;
    float intensity = 1.f;
    float capture_level = 0.f;

    LegacyState pose_state = LegacyState::Idle;
    LegacyState eye_state = LegacyState::Idle;
    LegacyState gaze_state = LegacyState::Idle;
    LegacyState trick_state = LegacyState::Idle;
    LegacyState overlay_state = LegacyState::Idle;

    const char* state_name = "idle";
    const char* overlay_kind = nullptr;
    const char* overlay_prev = nullptr;
    bool overlay_on = false;

    int eye_from = 0;
    int eye_to = 0;
    int eye_idx = 0;
    double eye_stiffness = 7;

    SpringDump spin;
    SpringDump tx;
    SpringDump ty;
    SpringDump squash;
    SpringDump blink;
    SpringDump eye_scale;
    SpringDump gaze_x;
    SpringDump gaze_y;
    SpringDump eye_morph;
    SpringDump overlay;
    SpringDump overlay_mix;
    SpringDump notify;
    SpringDump hum_dots;
    SpringDump shape_spring;
    SpringDump overlay_turn;

    double pose_scale = 1;
    double group_tx = 0;
    double group_ty = 0;
    double group_rot = 0;
    double group_sx = 1;
    double group_sy = 1;
    double group_opacity = 1;
    bool extras_turn_active = false;
    double extras_turn = 0;
    const char* trick_kind = nullptr;
    const char* effect_kind = nullptr;
    double view_min_x = -15;
    double view_min_y = -15;
    double view_width = 259;
    double view_height = 259;

    std::uint64_t command_hash = 0;
    int command_count = 0;
    std::uint64_t body_verb_hash = 0;
    int body_verb_count = 0;
    int body_point_count = 0;
    std::array<Vec2, kFrameBodyPointCapacity> body_points{};
    int particle_count = 0;
    int particle_spawn_queue = 0;
    int particle_belt_count = 0;
    std::array<ParticleFrameInfo, 16> particles{};
    int particle_info_count = 0;
};

const char* legacy_state_name(LegacyState s);
bool parse_legacy_state(std::string_view name, LegacyState& out);
const char* overlay_kind_name(LegacyState s); // MAP lookup; may be nullptr
const char* effect_name(Effect effect);
bool parse_effect(std::string_view name, Effect& out);

const char* system_state_name(SystemState s);
const char* cognitive_state_name(CognitiveState s);
const char* affective_state_name(AffectiveState s);

} // namespace expression
