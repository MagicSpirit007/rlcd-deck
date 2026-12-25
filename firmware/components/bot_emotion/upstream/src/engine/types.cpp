#include "expression/types.hpp"

#include <cstring>

namespace expression {

namespace {

constexpr const char* kLegacyNames[kLegacyStateCount] = {
    "sleeping",     "waking",     "idle",      "listening", "thinking",  "searching",
    "working",      "excited",    "surprised", "suspicious","angry",     "drowsy",
    "happy",        "curious",    "confused",  "bored",     "proud",     "shy",
    "sad",          "laughing",   "scared",    "playful",   "celebrate", "orbit",
    "radar",        "progress",   "spawning",  "humming",   "loading",   "dictating",
    "writing",      "sending",    "receiving", "uploading", "notifying", "alerting",
    "dragging",     "bouncing",   "powering-down",
};

constexpr const char* kOverlayMap[kLegacyStateCount] = {
    nullptr, nullptr, nullptr, nullptr, "dots", nullptr, nullptr, // sleeping..working
    nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr, nullptr,
    nullptr, nullptr, nullptr, nullptr, // laughing..celebrate
    "orbit", "radar", "progress", "gather", nullptr, "whirl", "wave", // orbit..dictating
    "pencil", "send", "receive", "dock", nullptr, "bang", nullptr, "ball", "standby",
};

} // namespace

const char* legacy_state_name(LegacyState s) {
    const int i = static_cast<int>(s);
    if (i < 0 || i >= kLegacyStateCount) return "";
    return kLegacyNames[i];
}

bool parse_legacy_state(std::string_view name, LegacyState& out) {
    for (int i = 0; i < kLegacyStateCount; i++) {
        if (name == kLegacyNames[i]) {
            out = static_cast<LegacyState>(i);
            return true;
        }
    }
    return false;
}

const char* overlay_kind_name(LegacyState s) {
    const int i = static_cast<int>(s);
    if (i < 0 || i >= kLegacyStateCount) return nullptr;
    return kOverlayMap[i];
}

const char* system_state_name(SystemState s) {
    switch (s) {
    case SystemState::Nominal:
        return "nominal";
    case SystemState::Sleeping:
        return "sleeping";
    case SystemState::Waking:
        return "waking";
    case SystemState::PoweringDown:
        return "powering-down";
    case SystemState::Error:
        return "error";
    }
    return "";
}

const char* cognitive_state_name(CognitiveState s) {
    switch (s) {
    case CognitiveState::Idle:
        return "idle";
    case CognitiveState::Listening:
        return "listening";
    case CognitiveState::Capturing:
        return "capturing";
    case CognitiveState::Thinking:
        return "thinking";
    case CognitiveState::Searching:
        return "searching";
    case CognitiveState::Working:
        return "working";
    case CognitiveState::Speaking:
        return "speaking";
    }
    return "";
}

const char* affective_state_name(AffectiveState s) {
    switch (s) {
    case AffectiveState::Neutral:
        return "neutral";
    case AffectiveState::Curious:
        return "curious";
    case AffectiveState::Happy:
        return "happy";
    case AffectiveState::Sad:
        return "sad";
    case AffectiveState::Excited:
        return "excited";
    case AffectiveState::Surprised:
        return "surprised";
    case AffectiveState::Suspicious:
        return "suspicious";
    case AffectiveState::Angry:
        return "angry";
    case AffectiveState::Drowsy:
        return "drowsy";
    case AffectiveState::Confused:
        return "confused";
    case AffectiveState::Bored:
        return "bored";
    case AffectiveState::Proud:
        return "proud";
    case AffectiveState::Shy:
        return "shy";
    case AffectiveState::Laughing:
        return "laughing";
    case AffectiveState::Scared:
        return "scared";
    case AffectiveState::Playful:
        return "playful";
    case AffectiveState::Celebrate:
        return "celebrate";
    case AffectiveState::Concerned:
        return "concerned";
    }
    return "";
}

const char* effect_name(Effect effect) {
    switch (effect) {
    case Effect::Fireworks:
        return "fireworks";
    case Effect::SpinTrail:
        return "spin-trail";
    case Effect::Ripple:
        return "ripple";
    case Effect::Shake:
        return "shake";
    case Effect::Sparkle:
        return "sparkle";
    case Effect::Hearts:
        return "hearts";
    case Effect::Shockwave:
        return "shockwave";
    case Effect::Hop:
        return "hop";
    case Effect::SpinDown:
        return "spin-down";
    case Effect::SpinCut:
        return "spin-cut";
    }
    return "";
}

bool parse_effect(std::string_view name, Effect& out) {
    if (name == "fireworks" || name == "burst" || name == "confetti") {
        out = Effect::Fireworks;
        return true;
    }
    if (name == "spin-trail" || name == "spin_trail" || name == "spinWild" || name == "spin-wild" ||
        name == "boot" || name == "power-on" || name == "poweron") {
        out = Effect::SpinTrail;
        return true;
    }
    if (name == "ripple" || name == "ping" || name == "sonar") {
        out = Effect::Ripple;
        return true;
    }
    if (name == "shake" || name == "wiggle" || name == "error-shake") {
        out = Effect::Shake;
        return true;
    }
    if (name == "sparkle" || name == "twinkle" || name == "glitter") {
        out = Effect::Sparkle;
        return true;
    }
    if (name == "hearts" || name == "heart" || name == "love") {
        out = Effect::Hearts;
        return true;
    }
    if (name == "shockwave" || name == "shock" || name == "impact" || name == "punch") {
        out = Effect::Shockwave;
        return true;
    }
    if (name == "hop" || name == "jump") {
        out = Effect::Hop;
        return true;
    }
    if (name == "spin-down" || name == "spin_down" || name == "shutdown" || name == "power-off" ||
        name == "poweroff") {
        out = Effect::SpinDown;
        return true;
    }
    if (name == "spin-cut" || name == "spin_cut" || name == "spin-burst" || name == "whirl") {
        out = Effect::SpinCut;
        return true;
    }
    return false;
}

} // namespace expression
