#pragma once

#include "expression/types.hpp"

namespace expression {

struct ResolvedChannels {
    LegacyState pose = LegacyState::Idle;
    LegacyState eyes = LegacyState::Idle;
    LegacyState tricks = LegacyState::Idle;
    LegacyState gaze = LegacyState::Idle;
    LegacyState overlay = LegacyState::Idle;
    float intensity = 1.f;
};

ResolvedChannels resolve_channels(SystemState system,
                                  CognitiveState cognitive,
                                  AffectiveState affective,
                                  float intensity);

LegacyState system_to_legacy(SystemState s);
LegacyState cognitive_to_legacy(CognitiveState s);
LegacyState affective_to_legacy(AffectiveState s);

} // namespace expression
