#pragma once

#include "expression/engine.hpp"
#include "expression/resolver.hpp"
#include "geometry_data.hpp"

#include <array>
#include <optional>
#include <string>
#include <vector>

namespace expression {
namespace sim {

inline constexpr int kMaxEyePts = 48;
inline constexpr int kMaxParticles = 128;
inline constexpr int kRibbonHist = 48;
inline constexpr int kMaxInk = 64;
inline constexpr int kSpanBins = 160;
inline constexpr int kRingN = 96;

struct FaceTune {
    double size = 0.86;
    double gap = 1.18;
    double height = 1;
    double eye_width = 0.96;
    double eye_height = 0.92;
};

struct Pose3 {
    double turn = 17;
    double tilt = -14;
    double roll = 29;
    double scale = 1;
};

struct PoseOut {
    double spin = 0;
    double tx = 0;
    double ty = 0;
    double squash = 1;
    double lid = 1;
    double eye_boost = 1;
};

struct GazeOut {
    double x = 0;
    double y = 0;
    double hold_lo = 2500;
    double hold_hi = 5500;
};

struct PoseCtx {
    double nod_until = 0;
    double nod_end = 0;
    double angry_shake_until = 0;
    double impulse_at = 0;
    double ty_kick = 0;
    double spin_kick = 0;
    bool force_sleep_eye = false;
    int wake_eye = -1;
    double wake_stiff = 7;
    bool wake_blink = false;
    bool waking_blinked = false;
    double slump_at = 0;
    double st_at = 0;
    int want_pn_turns = 0;
    int want_pn_dir = 0;
    bool want_pn = false;
    bool want_blink = false;
    int drag_cycle = -1;
    bool notify_pop = false;
    bool want_burst = false;
    double want_burst_n = 0;
    double want_burst_h = 0;
    bool waking_burst = false;
};

struct BlinkKey {
    double at = 0;
    double v = 1;
};

struct Trick {
    const char* kind = nullptr;
    double t0 = 0;
    double dir = 1;
    double turns = 1;
    double cut = 0; // seconds; 0 = play the full trick
};

struct Extras {
    std::optional<double> turn;
    double Kr = 0;
    double yi = 0;
    double ki = 0;
    double Yr = 0;
    double Zr = 0;
    double wi = 0;
    std::optional<double> lid_mul;
    std::optional<double> eye_boost;
    double hop = 0;
    bool done = true;
    bool want_hop = false;
};

struct OverlayExtras {
    double Lee = 0;
    double lift = 0;
    double pop = 1;
    double tone = 1;
    double yre = 0;
    double aX = 0;
    double wl = 0;
    double wre = 1;
    double fade = 0;
    double A2 = 19;
};

struct EffectClip {
    bool active = false;
    Effect kind = Effect::Fireworks;
    double t0 = 0;
    double dir = 1;
    double salt[16]{};
};

struct EffectEval {
    bool done = true;
    double tx = 0;
    double ty = 0;
    double rot = 0;
    double sx = 1;
    double sy = 1;
};

struct ShapeCache {
    const char* name = "";
    Path path;
    std::vector<Vec2> flat;
    std::vector<Vec2> ring;
    std::vector<double> span_l;
    std::vector<double> span_r;
    double span_y0 = 0;
    double span_y1 = 0;
    generated::FaceGeom face{};
    double radius = 114;
    double tilt = 1;
    double top = 0;
    double bottom = 228;
    double belt = 0;
};

struct Particle {
    bool alive = false;
    bool orbit = false;
    bool star = false;
    bool round = false;
    double x = 0, y = 0, vx = 0, vy = 0;
    double life = 0, max = 1, r = 4;
    double rot = 0, vr = 0;
    Color color{};
    double hue = 0, hue_span = 60, hue_vel = 20;
    double ret = 0;
    struct Orbit {
        double lam = 0, lam_vel = 1, tilt = 0.3, roll = 0;
        double rad = 116, rad_vel = 0, follow = 0.8, carry = 0, arc = 2.5;
    } orb;
    struct Hist {
        double x = 0, y = 0, l = 0, z = 0;
    };
    std::array<Hist, kRibbonHist> hist{};
    int hist_n = 0;
};

struct Plane {
    double tilt = 0.3;
    double roll = 0;
};

struct SpawnQ {
    double at = 0;
    int i = 0;
};

struct ParticleSystem {
    static constexpr int kMaxSpawnQueue = 16;
    Particle parts[kMaxParticles]{};
    int count = 0;
    Plane planes[4]{};
    int plane_n = 0;
    SpawnQ spawn[kMaxSpawnQueue]{};
    int spawn_n = 0;
    double spin = 0;
    double prev_spin = 0;
    double spin_vel = 0;
    double last = -1;
    double size_scale = 1;
    double hue0 = 0;
    int belt_n = 4;
    bool wide = false;
    bool sustain = false;
    bool seeding = false;
    bool cooling = false;
    double Re = generated::kRe;

    void clear();
    void burst(double n, double h, double g, Mulberry32& rng, double scale);
    void update(double now, double dt, double spin_angle, double size_sc, bool wide_style,
                bool sustain_belts, Mulberry32& rng, double scale);
    void render(IRenderer& r, bool front_layer) const;

private:
    Particle* alloc();
    void make_planes(int W, Mulberry32& rng);
    Vec2 project(const Particle::Orbit& W, double H) const;
    double depth(const Particle::Orbit& W, double H) const;
    void spawn_belt(double lam, double dir, int i, Mulberry32& rng, double scale);
};

double overlay_amount(const char* name, const char* cur, const char* prev, double yl, double mix);
void dots_pulse(double now, double overlay_at, int slot, double yl, bool reduce, double& lift,
                double& pop, double& tone);
OverlayExtras overlay_extras(double now, double state_at, const char* cur, const char* prev,
                             double yl, double mix, double R, bool reduce, double overlay_at);

// Simulation-only: pencil ink and receive-cycle RNG/tick. Must not run in render.
void step_overlay_fx(double now, double state_at, const char* cur, const char* prev, double yl,
                     double mix, double R, std::vector<Vec2>& ink, double& recv_dir, int& recv_tick,
                     Mulberry32& rng);

void paint_overlay(IRenderer& r, double now, double state_at, const char* cur, const char* prev,
                   double yl, double mix, double R, bool reduce, double overlay_at,
                   const Path& circle_path, const Path& pencil_path, const Path& bang_path,
                   const std::vector<Vec2>& ink, double recv_dir, Color fg);

void particles_clear(ParticleSystem& ps);
void particles_burst(ParticleSystem& ps, double n, double h, double g, Mulberry32& rng, double scale);
void particles_update(ParticleSystem& ps, double now, double dt, double spin, double size_scale,
                      bool wide, bool sustain, Mulberry32& rng, double scale);
void particles_render_back(const ParticleSystem& ps, IRenderer& r);
void particles_render_front(const ParticleSystem& ps, IRenderer& r);

EffectEval eval_effect(const EffectClip* clip, double now);
void paint_effect(IRenderer& r, const EffectClip& clip, double now, double R);

bool is_cycle_state(LegacyState s);
double cycle_on_ms(LegacyState s);

struct EyePaint {
    Path d;
    Mat3 xf;
    bool visible = true;
    Vec2 centroid{};
};

PoseOut apply_pose(LegacyState state, double mt, double dt_state, double now, PoseCtx& ctx,
                   int eye_to, double eye_morph_x, double blink_x, Mulberry32& rng);
GazeOut next_gaze(LegacyState state, Mulberry32& rng);

double hop_y(double hop_at, double now);
Trick start_trick(const char* kind, Mulberry32& rng, double now);
Extras eval_trick(const Trick* trick, double now);
Spring make_spin_turn(double turns, double dir);
bool spin_turn_settled(const Spring& s);

void queue_blink(std::vector<BlinkKey>& q, double now, Mulberry32& rng);
std::optional<double> consume_blink(std::vector<BlinkKey>& q, double now);

bool is_v_t(LegacyState s);
bool is_b_t(LegacyState s);
bool is_wink_state(LegacyState s);
const int* eye_playlist(LegacyState s, int& n);
void eye_hold_ms(LegacyState s, double& lo, double& hi);
bool blink_ms(LegacyState s, double& lo, double& hi);

double overlay_view_zoom(const char* kind, double scale);
double pose_scale_of(const char* shape_name);
double shape_eye_scale(const char* shape_name);

void ensure_shape_cache();
const ShapeCache& shape_cache(int index);
int shape_index(std::string_view name);
Path capsule_path(double n, double e, double R);
Path taper_path(double n, double e, double t, double R);
std::vector<Vec2> overlay_ring(const char* kind, double R, const std::vector<Vec2>& tear_ring);
std::vector<double> solid_radii(const generated::SolidSample* solid, int n, double angle, int bins = 96);
std::vector<Vec2> turn_at(int shape_i, const std::vector<Vec2>& ring, double yaw, double R);

inline constexpr FaceTune kFaceTune{};
inline constexpr Pose3 kLoginPose{0, 0, 0, 1};
inline constexpr Pose3 kPoseHome{0, 0, 0, 1};

inline constexpr double kSprSpin[2] = {5, 0.9};
inline constexpr double kSprX[2] = {3.5, 1};
inline constexpr double kSprY[2] = {4, 1};
inline constexpr double kSprSquash[2] = {10, 0.8};
inline constexpr double kSprBlink[2] = {26, 1};
inline constexpr double kSprEyeScale[2] = {9, 0.85};
inline constexpr double kSprGaze[2] = {13, 1};
inline constexpr double kSprNotify[2] = {9, 0.55};
inline constexpr double kSprHum[2] = {6, 1};
inline constexpr double kSprOverlay[2] = {14, 1};
inline constexpr double kSprOverlayMix[2] = {11, 1};
inline constexpr double kSprShape[2] = {10, 1};
inline constexpr double kSprOverlayTurn[2] = {14, 1};
inline constexpr double kSprSpinTurn[2] = {6.2, 1};
inline constexpr double kSprCutSettle[2] = {4.0, 1};

inline constexpr double kPBlend = 0.62;
inline constexpr double kDotR = 22;
inline constexpr double kDotGap = 62;
inline constexpr double kPop0 = 0.84;
inline constexpr double kPop1 = 0.22;
inline constexpr double kSendMs = 1500;
inline constexpr double kRecvMs = 1700;
inline constexpr double kPencilMs = 2500;
inline constexpr double kCycleOff = 1500;
inline constexpr double kHopDur = 0.5 + 0.382 + 0.27 + 0.177;
// Truncated spin-trail: original speed, then hard stop. Shorter than ripple.
inline constexpr double kSpinCutDur = 0.60;

} // namespace sim
} // namespace expression
