#include "expression/resolver.hpp"

namespace expression {

LegacyState system_to_legacy(SystemState s) {
    switch (s) {
    case SystemState::Sleeping:
        return LegacyState::Sleeping;
    case SystemState::Waking:
        return LegacyState::Waking;
    case SystemState::PoweringDown:
        return LegacyState::PoweringDown;
    case SystemState::Error:
        return LegacyState::Alerting;
    case SystemState::Nominal:
    default:
        return LegacyState::Idle;
    }
}

LegacyState cognitive_to_legacy(CognitiveState s) {
    switch (s) {
    case CognitiveState::Listening:
        return LegacyState::Listening;
    case CognitiveState::Capturing:
        return LegacyState::Listening;
    case CognitiveState::Thinking:
        return LegacyState::Thinking;
    case CognitiveState::Searching:
        return LegacyState::Searching;
    case CognitiveState::Working:
        return LegacyState::Working;
    case CognitiveState::Speaking:
        return LegacyState::Dictating;
    case CognitiveState::Idle:
    default:
        return LegacyState::Idle;
    }
}

LegacyState affective_to_legacy(AffectiveState s) {
    switch (s) {
    case AffectiveState::Curious:
        return LegacyState::Curious;
    case AffectiveState::Happy:
        return LegacyState::Happy;
    case AffectiveState::Sad:
        return LegacyState::Sad;
    case AffectiveState::Excited:
        return LegacyState::Excited;
    case AffectiveState::Surprised:
        return LegacyState::Surprised;
    case AffectiveState::Suspicious:
    case AffectiveState::Concerned:
        return LegacyState::Suspicious;
    case AffectiveState::Angry:
        return LegacyState::Angry;
    case AffectiveState::Drowsy:
        return LegacyState::Drowsy;
    case AffectiveState::Confused:
        return LegacyState::Confused;
    case AffectiveState::Bored:
        return LegacyState::Bored;
    case AffectiveState::Proud:
        return LegacyState::Proud;
    case AffectiveState::Shy:
        return LegacyState::Shy;
    case AffectiveState::Laughing:
        return LegacyState::Laughing;
    case AffectiveState::Scared:
        return LegacyState::Scared;
    case AffectiveState::Playful:
        return LegacyState::Playful;
    case AffectiveState::Celebrate:
        return LegacyState::Celebrate;
    case AffectiveState::Neutral:
    default:
        return LegacyState::Idle;
    }
}

ResolvedChannels resolve_channels(SystemState system,
                                  CognitiveState cognitive,
                                  AffectiveState affective,
                                  float intensity) {
    ResolvedChannels ch;
    ch.intensity = clampf(intensity, 0.f, 1.f);
    if (system != SystemState::Nominal) {
        const LegacyState s = system_to_legacy(system);
        ch.pose = ch.eyes = ch.tricks = ch.gaze = ch.overlay = s;
        ch.intensity = 1.f;
        return ch;
    }
    const LegacyState cog = cognitive_to_legacy(cognitive);
    const LegacyState aff = affective == AffectiveState::Neutral
        ? LegacyState::Idle
        : affective_to_legacy(affective);
    ch.pose = aff;
    ch.eyes = aff;
    ch.tricks = aff;
    ch.gaze = cog;
    ch.overlay = cog;
    return ch;
}

} // namespace expression
