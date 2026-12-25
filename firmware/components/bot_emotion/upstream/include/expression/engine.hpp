#pragma once

#include "expression/renderer.hpp"
#include "expression/types.hpp"

#include <chrono>
#include <cstdint>
#include <memory>
#include <string_view>

namespace expression {

class CharacterEngine {
public:
    CharacterEngine();
    explicit CharacterEngine(std::uint32_t seed);
    ~CharacterEngine();

    CharacterEngine(const CharacterEngine&) = delete;
    CharacterEngine& operator=(const CharacterEngine&) = delete;
    CharacterEngine(CharacterEngine&&) noexcept;
    CharacterEngine& operator=(CharacterEngine&&) noexcept;

    void reset(std::uint32_t seed);

    bool set_state(LegacyState state);
    bool set_state(std::string_view name);
    bool set_state(LegacyState state, bool reset_eyes);
    bool set_state(std::string_view name, bool reset_eyes);

    // One-shot effects. They do not change LegacyState; call while idle or
    // any pose. play_effect is the stable entry; named helpers match it.
    bool play_effect(Effect effect);
    bool play_effect(std::string_view name);
    void play_fireworks();
    void play_spin_trail(); // boot
    void play_spin_down();  // shutdown, reverse spin
    void play_spin_cut();   // truncated spin-trail; face springs back, trails keep cooling
    void play_ripple();
    void play_shake();
    void play_sparkle();
    void play_hearts();
    void play_shockwave();
    void play_hop();
    void burst_particles(); // alias of play_fireworks

    void set_system_state(SystemState state);
    void set_cognitive_state(CognitiveState state);
    void set_affective_state(AffectiveState state, float intensity);
    // The caller publishes only a normalized snapshot. Smoothing and drawing
    // remain on the CharacterEngine tick/render thread.
    void set_capture_level(float level);

    void update(std::chrono::microseconds delta);
    void render(IRenderer& renderer) const;

    FrameInfo frame_info() const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

} // namespace expression
