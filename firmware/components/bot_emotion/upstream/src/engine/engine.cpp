#include "sim.hpp"

#include "expression/engine.hpp"
#include "expression/recording_renderer.hpp"

#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdint>
#include <cstring>
#include <string>
#include <utility>

namespace expression {
namespace {

using sim::PoseCtx;
using sim::BlinkKey;
using sim::Trick;
using sim::Extras;
using sim::ShapeCache;
using sim::kMaxEyePts;
using sim::kFaceTune;
using sim::kLoginPose;
using sim::kPoseHome;

constexpr Color kFg{0, 0, 0, 255};
constexpr Color kEyeBg{0xf0, 0xee, 0xe8, 255};
constexpr Color kBadge{0x1d, 0x9b, 0xf0, 255};
constexpr Color kCaptureWave{0x8c, 0x8c, 0x8c, 255};
constexpr Color kCognitiveHint{0x91, 0x91, 0x91, 255};
constexpr double kProductPixelsPerUnit = 466.0 * 0.82 / 259.0;
constexpr double kBadgeRadius = 4.0;
constexpr double kBadgeRadiusRef = 20.0; // reference radius for gaze dodge scaling

SpringDump dump(const Spring& s) { return {s.x, s.v, s.t}; }

std::uint64_t path_verb_hash(const Path& path) {
    std::string canonical;
    canonical.reserve(path.verbs.size());
    for (const PathVerb verb : path.verbs) {
        char token = 'Z';
        switch (verb) {
        case PathVerb::Move: token = 'M'; break;
        case PathVerb::Line: token = 'L'; break;
        case PathVerb::Quad: token = 'Q'; break;
        case PathVerb::Cubic: token = 'C'; break;
        case PathVerb::Close: token = 'Z'; break;
        }
        canonical.push_back(token);
    }
    return fnv1a64(canonical);
}

void copy_eye(int index, int side, Vec2* out) {
    for (int i = 0; i < generated::kEyePoints; i++) {
        out[i].x = generated::kEyes[index][side][i][0];
        out[i].y = generated::kEyes[index][side][i][1];
    }
}

} // namespace

struct CharacterEngine::Impl {
    Mulberry32 rng{1};
    std::uint32_t seed = 1;
    ControlMode mode = ControlMode::Direct;
    SystemState system = SystemState::Nominal;
    CognitiveState cognitive = CognitiveState::Idle;
    AffectiveState affective = AffectiveState::Neutral;
    float intensity = 1.f;
    double capture_target = 0;
    double capture_level = 0;
    ResolvedChannels ch{};

    LegacyState state = LegacyState::Idle;
    int shape_i = 0;
    bool pending_tick = true;
    int frame = 0;
    double t0 = 0;
    double last = 0;
    double state_at = 0;

    Spring spin = make_spring(0);
    Spring tx = make_spring(0);
    Spring ty = make_spring(0);
    Spring squash = make_spring(1);
    Spring blink = make_spring(1);
    Spring eye_scale = make_spring(1);
    Spring gaze_x = make_spring(0);
    Spring gaze_y = make_spring(0);
    Spring eye_morph = make_spring(1);
    Spring overlay = make_spring(0);
    Spring overlay_mix = make_spring(1);
    Spring notify = make_spring(0);
    Spring hum_dots = make_spring(0);
    Spring shape_spring = make_spring(1);
    Spring overlay_turn = make_spring(0);
    Spring spin_turn_s = make_spring(0);
    bool has_spin_turn = false;

    int eye_from = 0, eye_to = 0, eye_idx = 0;
    double eye_stiff = 7;
    Vec2 from_poly[2][kMaxEyePts]{};
    bool has_from_poly = false;

    double eye_until = 0, blink_until = 0, gaze_until = 0, wink_until = 0, wink_at = -1e9;
    int wink_eye = 0;
    std::vector<BlinkKey> blink_q;
    PoseCtx ctx{};
    Trick trick{};
    bool has_trick = false;
    double hop_at = -1;
    double trick_at = 0;
    int trick_cycle = 0;
    bool wild_wide = false;
    double celebrate_at = -1;
    double ov_spin = 0, ov_turn_acc = 0;
    bool ov_on = false;
    int ov_turn_dir = 1;
    const char* ov_kind = nullptr;
    const char* ov_prev = nullptr;
    const char* ov_target = nullptr;
    bool ov_rest = false;
    double ov_rest_at = 0;
    double overlay_at = 0;
    double recv_dir = -0.7;
    int recv_tick = -1;
    std::vector<Vec2> ink;
    std::int64_t time_acc_scaled = 0; // microseconds * 120; 1_000_000 == one 1/120 s step
    Path circle_path, pencil_path, bang_path;
    sim::ParticleSystem particles;
    sim::EffectClip fx{};
    sim::EffectEval fx_eval{};
    Extras extras{};
    bool cut_settle_on = false;
    Spring cut_turn = make_spring(0);
    Spring cut_yr = make_spring(0);
    std::optional<double> vis_turn{};
    double vis_yr = 0;
    double pose_scale = 1;
    double px_w = 259;
    double part_scale = 1;
    double emphasis_blend = 0;
    std::uint64_t last_hash = 0;
    int last_cmds = 0;

    // last paint snapshot
    double g_tx = 0, g_ty = 0, g_rot = 0, g_sx = 1, g_sy = 1, g_op = 1;
    double view_min = -15, view_size = 259;
    Path body;
    Vec2 eye_poly[2][kMaxEyePts]{};
    Mat3 eye_xf[2]{};
    bool eye_vis[2]{true, true};
    bool badge_on = false;
    Vec2 badge_c{};
    double badge_r = 0;
    double badge_opa = 1;
    sim::OverlayExtras ovx{};

    void discard_build_rng() {
        rng.discard(); // clip id
        rng.discard(); // fx uid
    }

    PoseCtx fresh_ctx(double now) {
        PoseCtx c;
        c.nod_until = now + 1800;
        c.impulse_at = now + rng.rand(500, 1200);
        c.st_at = now + rng.rand(6000, 10000);
        c.drag_cycle = -1;
        return c;
    }

    void morph_eyes(int index, double stiff) {
        if (index == eye_to && eye_morph.t == 1) return;
        const double t = clamp(eye_morph.x, 0, 1);
        current_polys(t, from_poly[0], from_poly[1]);
        has_from_poly = true;
        eye_from = eye_to;
        eye_to = index;
        eye_morph.x = 0;
        eye_morph.v = 0;
        eye_morph.t = 1;
        eye_stiff = stiff;
    }

    void current_polys(double t, Vec2* left, Vec2* right) {
        Vec2 a0[kMaxEyePts], a1[kMaxEyePts], b0[kMaxEyePts], b1[kMaxEyePts];
        if (has_from_poly) {
            std::memcpy(a0, from_poly[0], sizeof(a0));
            std::memcpy(a1, from_poly[1], sizeof(a1));
        } else {
            copy_eye(eye_from, 0, a0);
            copy_eye(eye_from, 1, a1);
        }
        copy_eye(eye_to, 0, b0);
        copy_eye(eye_to, 1, b1);
        lerp_poly(a0, b0, generated::kEyePoints, t, left);
        lerp_poly(a1, b1, generated::kEyePoints, t, right);
    }

    void apply_set_state(LegacyState name, bool reset_eyes) {
        state = name;
        ch.pose = ch.eyes = ch.tricks = ch.gaze = ch.overlay = name;
        ch.intensity = 1.f;
        state_at = now_ms();
        int n = 0;
        const int* list = sim::eye_playlist(name, n);
        eye_idx = 0;
        if (reset_eyes) {
            eye_from = list[0];
            eye_to = list[0];
            has_from_poly = false;
            eye_morph.x = 1;
            eye_morph.t = 1;
            eye_morph.v = 0;
        } else if (name != LegacyState::Sleeping && name != LegacyState::Waking) {
            morph_eyes(list[0], name == LegacyState::Excited ? 10 : 8);
        }
        double lo, hi;
        sim::eye_hold_ms(name, lo, hi);
        eye_until = state_at + rng.rand(lo, hi);
        if (sim::blink_ms(name, lo, hi)) blink_until = state_at + rng.rand(1500, 7000);
        else blink_until = 1e300;
        gaze_until = state_at + rng.rand(500, 1400);
        wink_until = state_at + rng.rand(3000, 8000);
        ctx = fresh_ctx(state_at);
        if (name == LegacyState::Excited) ctx.st_at = state_at + rng.rand(400, 1100);
        else if (name == LegacyState::Searching) ctx.st_at = state_at + rng.rand(800, 1600);
        else if (name == LegacyState::Working) ctx.st_at = state_at + rng.rand(1200, 2400);
        else ctx.st_at = state_at + rng.rand(6000, 10000);
        celebrate_at = name == LegacyState::Celebrate ? state_at + 140 : -1;
        has_trick = false;
        has_spin_turn = false;
        hop_at = -1;
        wild_wide = false;
        if (name != LegacyState::Writing) ink.clear();
        if (name != LegacyState::Waking && name != LegacyState::Sleeping &&
            name != LegacyState::Drowsy) {
            sim::queue_blink(blink_q, state_at, rng);
        }
        pending_tick = true;
    }

    void arm_effect(Effect effect) {
        fx.active = true;
        fx.kind = effect;
        fx.t0 = now_ms();
        fx.dir = 1;
        for (double& salt : fx.salt) salt = 0;
        if (effect == Effect::Shake) fx.dir = static_cast<double>(rng.sign());
        if (effect == Effect::Sparkle || effect == Effect::Hearts) {
            for (double& salt : fx.salt) salt = rng.next();
        }
        pending_tick = true;
    }

    void fire_confetti() {
        particles.Re = generated::kRe;
        // Radial burst (22 particles). Spawn scale 0.42 keeps
        // scraps on the full-bleed disk (the old 0.68 paper ring is gone).
        sim::particles_burst(particles, 22, 1.1, 0.3, rng, 0.42);
        pending_tick = true;
    }

    static double wrap_pi(double a) {
        while (a > kPi) a -= 2 * kPi;
        while (a < -kPi) a += 2 * kPi;
        return a;
    }

    static double wrap_deg(double a) {
        while (a > 180.0) a -= 360.0;
        while (a < -180.0) a += 360.0;
        return a;
    }

    void begin_cut_settle(double turn_rad, double yr_deg) {
        cut_turn = make_spring(wrap_pi(turn_rad));
        cut_turn.t = 0;
        cut_turn.v = 0;
        cut_yr = make_spring(wrap_deg(yr_deg));
        cut_yr.t = 0;
        cut_yr.v = 0;
        cut_settle_on = true;
    }

    void play_spin_wild(double dir, double cut) {
        has_spin_turn = false;
        hop_at = -1;
        cut_settle_on = false;
        trick = sim::start_trick("spinWild", rng, now_ms());
        trick.dir = dir;
        trick.cut = cut;
        has_trick = true;
        pending_tick = true;
    }

    void hop(double now, bool restart = false) {
        if (restart || hop_at < 0) hop_at = now;
    }

    void play_named_effect(Effect effect) {
        arm_effect(effect);
        switch (effect) {
        case Effect::Fireworks:
            fire_confetti();
            break;
        case Effect::SpinTrail:
            play_spin_wild(1.0, 0.0);
            break;
        case Effect::SpinDown:
            play_spin_wild(-1.0, 0.0);
            break;
        case Effect::SpinCut:
            play_spin_wild(1.0, sim::kSpinCutDur);
            break;
        default:
            break;
        }
    }

    void apply_resolved(bool pose_changed) {
        ch = resolve_channels(system, cognitive, affective, intensity);
        if (pose_changed) {
            mode = ControlMode::Resolved;
            apply_set_state(ch.pose, false);
            // restore channels after apply_set_state overwrote them
            ch = resolve_channels(system, cognitive, affective, intensity);
            state = ch.pose;
        }
        mode = ControlMode::Resolved;
        pending_tick = true;
    }

    double now_ms() const { return t0 + static_cast<double>(frame) * 1000.0 / 120.0; }

    void pn(int turns, int dir) {
        if (has_spin_turn) return;
        spin_turn_s = sim::make_spin_turn(static_cast<double>(turns), static_cast<double>(dir));
        has_spin_turn = true;
    }

    void step_overlay(double now) {
        // Conversation hints never participate in the legacy body/icon morph.
        // Clear the spring as well, so waking from a Direct screensaver frame
        // cannot leave the face shrunk or its eyes hidden for a release tail.
        if (mode == ControlMode::Resolved && system == SystemState::Nominal) {
            overlay = make_spring(0);
            overlay_turn = make_spring(0);
            ov_turn_acc = 0;
            ov_on = false;
            ov_kind = ov_prev = ov_target = nullptr;
            ov_rest = false;
            return;
        }
        const char* want = overlay_kind_name(ch.overlay);
        if (want != ov_target) {
            ov_target = want;
            overlay_at = now;
            ov_rest = false;
            ov_rest_at = 0;
        }
        bool on = want != nullptr;
        if (want && sim::is_cycle_state(ch.overlay)) {
            if (!ov_rest && now - overlay_at > sim::cycle_on_ms(ch.overlay)) {
                ov_rest = true;
                ov_rest_at = now;
            } else if (ov_rest && now - ov_rest_at > sim::kCycleOff) {
                ov_rest = false;
                overlay_at = now;
            }
            on = !ov_rest;
        }
        overlay.t = on ? 1 : 0;
        if (on != ov_on) {
            if (on) ov_turn_dir = rng.sign();
            ov_turn_acc += kPi * ov_turn_dir;
            overlay_turn.t = ov_turn_acc;
            ov_on = on;
        }
        if (want && want != ov_kind) {
            if (ov_kind && overlay.x > 0.02) {
                ov_prev = ov_kind;
                overlay_mix.x = 0;
                overlay_mix.v = 0;
                overlay_mix.t = 1;
            } else {
                ov_prev = nullptr;
                overlay_mix.x = 1;
                overlay_mix.v = 0;
                overlay_mix.t = 1;
            }
            ov_kind = want;
            overlay_at = now;
            if (want && std::strcmp(want, "pencil") != 0) ink.clear();
        }
        if (!want && overlay.x < 0.004) {
            ov_kind = nullptr;
            ov_prev = nullptr;
        }
        if (overlay_mix.x > 0.996) ov_prev = nullptr;
    }

    void tick(double now, double dt, bool build_snapshot = true) {
        const double capture_goal = system == SystemState::Nominal &&
                                            cognitive == CognitiveState::Capturing
                                        ? capture_target
                                        : 0.0;
        const double tau = capture_goal > capture_level ? 0.080 : 0.220;
        const double alpha = 1.0 - std::exp(-std::max(0.0, dt) / tau);
        capture_level += (capture_goal - capture_level) * alpha;
        const double mt = (now - t0) / 1000.0;
        const double dt_state = (now - state_at) / 1000.0;
        PoseCtx idle_ctx = ctx;
        const sim::PoseOut idle_pose =
            sim::apply_pose(LegacyState::Idle, mt, dt_state, now, idle_ctx, eye_to, eye_morph.x,
                            blink.x, rng);
        sim::PoseOut pose = sim::apply_pose(ch.pose, mt, dt_state, now, ctx, eye_to, eye_morph.x,
                                            blink.x, rng);
        const double inten = (mode == ControlMode::Resolved) ? ch.intensity : 1.0;
        if (inten < 0.999 && ch.pose != LegacyState::Idle) {
            pose.spin = lerp(idle_pose.spin, pose.spin, inten);
            pose.tx = lerp(idle_pose.tx, pose.tx, inten);
            pose.ty = lerp(idle_pose.ty, pose.ty, inten);
            pose.squash = lerp(idle_pose.squash, pose.squash, inten);
            pose.lid = lerp(idle_pose.lid, pose.lid, inten);
            pose.eye_boost = lerp(idle_pose.eye_boost, pose.eye_boost, inten);
        }
        spin.t = pose.spin;
        tx.t = pose.tx;
        ty.t = pose.ty;
        squash.t = pose.squash;
        eye_scale.t = pose.eye_boost;
        if (ctx.ty_kick) {
            ty.v += ctx.ty_kick;
            ctx.ty_kick = 0;
        }
        if (ctx.spin_kick) {
            spin.v += ctx.spin_kick;
            ctx.spin_kick = 0;
        }
        if (ctx.force_sleep_eye) {
            ctx.force_sleep_eye = false;
            morph_eyes(13, 11);
        }
        if (ctx.wake_eye >= 0) {
            morph_eyes(ctx.wake_eye, ctx.wake_stiff);
            ctx.wake_eye = -1;
        }
        if (ctx.wake_blink && !ctx.waking_blinked && blink_q.empty()) {
            sim::queue_blink(blink_q, now, rng);
            ctx.waking_blinked = true;
        }
        ctx.wake_blink = false;
        if (ctx.want_blink) {
            sim::queue_blink(blink_q, now, rng);
            ctx.want_blink = false;
        }
        if (ctx.want_pn) {
            pn(ctx.want_pn_turns, ctx.want_pn_dir);
            ctx.want_pn = false;
        }
        if (ctx.want_burst) {
            const double R = generated::kRe;
            const auto& sh = sim::shape_cache(shape_i);
            particles.Re = R;
            // Keep wake-up scraps inside the product viewport's 8 px safety margin.
            sim::particles_burst(particles, ctx.want_burst_n, ctx.want_burst_h, 0, rng,
                                 (sh.belt / R) * 0.78);
            ctx.waking_burst = true;
            ctx.want_burst = false;
        }

        step_overlay(now);

        if (celebrate_at > 0 && now >= celebrate_at && !has_trick && !has_spin_turn) {
            trick = sim::start_trick("spinWild", rng, now);
            has_trick = true;
            celebrate_at = now + 6200;
        }

        if (now >= trick_at) {
            if ((sim::is_v_t(ch.tricks) || sim::is_b_t(ch.tricks)) && !has_spin_turn && hop_at < 0 &&
                !has_trick) {
                const double z = rng.next();
                if (sim::is_v_t(ch.tricks)) {
                    if (z < 0.55) pn(1, rng.sign());
                    else {
                        trick = sim::start_trick("spinBounce", rng, now);
                        has_trick = true;
                    }
                } else if (z < 0.34) {
                    trick = sim::start_trick("spinBounce", rng, now);
                    has_trick = true;
                } else if (z < 0.62) hop(now);
                else if (z < 0.86) {
                    trick = sim::start_trick("spinDizzy", rng, now);
                    has_trick = true;
                } else {
                    pn(1, rng.sign());
                }
            }
            trick_at = now + rng.rand(9000, 18000);
        }

        extras = sim::eval_trick(has_trick ? &trick : nullptr, now);
        if (extras.want_hop) hop(now);
        if (extras.done && has_trick) {
            if (trick.cut > 0) begin_cut_settle(extras.turn.value_or(0), extras.Yr);
            has_trick = false;
        }
        fx_eval = sim::eval_effect(fx.active ? &fx : nullptr, now);
        if (fx_eval.done) fx.active = false;
        double hopv = sim::hop_y(hop_at, now);
        if (hopv > 1e299) {
            hop_at = -1;
            hopv = 0;
        }
        std::optional<double> turn = extras.turn;
        if (has_spin_turn) {
            turn = (turn.value_or(0)) + spin_turn_s.x;
            if (sim::spin_turn_settled(spin_turn_s)) has_spin_turn = false;
        }
        extras.turn = turn;
        extras.hop = hopv;
        if (extras.eye_boost) eye_scale.t = *extras.eye_boost;

        if (ch.eyes != LegacyState::Waking && ch.eyes != LegacyState::Sleeping && now >= eye_until) {
            int n = 0;
            const int* list = sim::eye_playlist(ch.eyes, n);
            eye_idx = (eye_idx + 1 + static_cast<int>(std::floor(rng.rand(0, n - 1)))) % n;
            const double stiff =
                (ch.eyes == LegacyState::Searching || ch.eyes == LegacyState::Excited) ? 10 : 6;
            morph_eyes(list[eye_idx], stiff);
            double lo, hi;
            sim::eye_hold_ms(ch.eyes, lo, hi);
            eye_until = now + rng.rand(lo, hi);
        }

        double blo, bhi;
        if (sim::blink_ms(ch.eyes, blo, bhi) && now >= blink_until) {
            sim::queue_blink(blink_q, now, rng);
            blink_until = now + rng.rand(blo, bhi);
        }
        auto blink_key = sim::consume_blink(blink_q, now);
        if (blink_key) blink.t = *blink_key;
        else if (blink_q.empty()) blink.t = extras.lid_mul.value_or(pose.lid);

        if (now >= gaze_until) {
            const sim::GazeOut gz = sim::next_gaze(ch.gaze, rng);
            gaze_x.t = gz.x;
            gaze_y.t = gz.y;
            gaze_until = now + rng.rand(gz.hold_lo, gz.hold_hi);
        }

        if (sim::is_wink_state(ch.tricks) && now >= wink_until) {
            wink_at = now;
            wink_eye = rng.next() < 0.5 ? 0 : 1;
            wink_until = now + rng.rand(4500, 10000);
        }

        const bool humming = ch.pose == LegacyState::Humming;
        const bool loading = ch.pose == LegacyState::Loading;
        if (humming || loading) {
            const double Zt = dt_state;
            const double dn = loading ? 3 : 1.6;
            const double on = Zt < 0.5 ? 7 * ease_k2(Zt / 0.5)
                                       : Zt < 1.3 ? 7 + (dn - 7) * ease_k2((Zt - 0.5) / 0.8)
                                                  : dn + 0.3 * std::sin(Zt * 0.5);
            ov_spin += on * dt;
        }

        const int n_steps = spring_steps(dt);
        const double step = dt / n_steps;
        for (int i = 0; i < n_steps; i++) {
            step_spring(eye_morph, eye_stiff, 1, step);
            if (has_spin_turn) step_spring(spin_turn_s, sim::kSprSpinTurn[0], sim::kSprSpinTurn[1], step);
            if (cut_settle_on) {
                step_spring(cut_turn, sim::kSprCutSettle[0], sim::kSprCutSettle[1], step);
                step_spring(cut_yr, sim::kSprCutSettle[0], sim::kSprCutSettle[1], step);
            }
            step_spring(spin, sim::kSprSpin[0], sim::kSprSpin[1], step);
            step_spring(tx, sim::kSprX[0], sim::kSprX[1], step);
            step_spring(ty, sim::kSprY[0], sim::kSprY[1], step);
            step_spring(squash, sim::kSprSquash[0], sim::kSprSquash[1], step);
            step_spring(blink, sim::kSprBlink[0], sim::kSprBlink[1], step);
            step_spring(eye_scale, sim::kSprEyeScale[0], sim::kSprEyeScale[1], step);
            step_spring(notify, sim::kSprNotify[0], sim::kSprNotify[1], step);
            step_spring(hum_dots, sim::kSprHum[0], sim::kSprHum[1], step);
            step_spring(gaze_x, sim::kSprGaze[0], sim::kSprGaze[1], step);
            step_spring(gaze_y, sim::kSprGaze[0], sim::kSprGaze[1], step);
            step_spring(overlay, sim::kSprOverlay[0], sim::kSprOverlay[1], step);
            step_spring(overlay_mix, sim::kSprOverlayMix[0], sim::kSprOverlayMix[1], step);
            step_spring(shape_spring, sim::kSprShape[0], sim::kSprShape[1], step);
            step_spring(overlay_turn, sim::kSprOverlayTurn[0], sim::kSprOverlayTurn[1], step);
        }
        notify.t = ch.pose == LegacyState::Notifying ? 1 : 0;
        hum_dots.t = ch.pose == LegacyState::Humming ? 1 : 0;

        if (cut_settle_on && std::abs(cut_turn.x) < 0.006 && std::abs(cut_turn.v) < 0.02 &&
            std::abs(cut_yr.x) < 0.4 && std::abs(cut_yr.v) < 1.5) {
            cut_settle_on = false;
        }
        vis_turn = extras.turn;
        vis_yr = extras.Yr;
        if (!vis_turn && cut_settle_on) {
            vis_turn = cut_turn.x;
            vis_yr = cut_yr.x;
        }

        double spin_angle = 0;
        if (has_spin_turn) spin_angle = spin_turn_s.x;
        else if (extras.turn) spin_angle = *extras.turn;
        else if (humming || loading) spin_angle = ov_spin;

        const auto& sh = sim::shape_cache(shape_i);
        double particle_belt = sh.belt;
        if (loading) {
            particle_belt += (52.0 - particle_belt) * clamp(overlay.x, 0, 1);
        }
        particles.Re = generated::kRe;
        sim::particles_update(particles, now, dt, spin_angle, part_scale,
                              (has_trick && trick.kind && std::strcmp(trick.kind, "spinWild") == 0) ||
                                  wild_wide || humming,
                              humming || loading, rng, particle_belt / generated::kRe);

        const double yl = clamp(overlay.x, 0, 1);
        const double mix = clamp(overlay_mix.x, 0, 1);
        sim::step_overlay_fx(now, state_at, ov_kind, ov_prev, yl, mix, generated::kRe, ink, recv_dir,
                             recv_tick, rng);
        if (build_snapshot) paint_snapshot(now);
    }

    double wink_lid(double base, double now, int i) const {
        double lid = std::max(base, 0.04);
        if (i == wink_eye && now < wink_at + 320) {
            const double xr = (now - wink_at) / 320;
            const double Fr = xr < 0.42 ? 1 - xr / 0.42 : (xr - 0.42) / 0.58;
            lid = std::max(lid * clamp(Fr, 0, 1), 0.04);
        }
        return lid;
    }

    void paint_snapshot(double now) {
        const double inten = (mode == ControlMode::Resolved) ? ch.intensity : 1.0;
        sim::ensure_shape_cache();
        const double R = generated::kRe;
        const auto& shape = sim::shape_cache(shape_i);
        const generated::FaceGeom face = shape.face;
        const double yl = clamp(overlay.x, 0, 1);
        const double mix = clamp(overlay_mix.x, 0, 1);
        ovx = sim::overlay_extras(now, state_at, ov_kind, ov_prev, yl, mix, R, false, overlay_at);
        const double bodyW = 1 - yl;
        const Extras& ex = extras;
        g_tx = tx.x * bodyW + ex.yi * bodyW + ovx.yre * yl + fx_eval.tx;
        g_ty = (ty.x + ex.hop) * bodyW + ex.ki * bodyW - ovx.lift * ovx.Lee + ovx.aX * yl + fx_eval.ty;
        g_rot = (spin.x * bodyW + ex.Kr * bodyW) * shape.tilt + vis_yr * bodyW + ovx.wl * yl +
                fx_eval.rot;
        g_sx = (bodyW + ovx.wre * yl) * fx_eval.sx;
        g_sy = (squash.x * bodyW + ovx.wre * yl) * fx_eval.sy;
        g_op = ((1 - (1 - ovx.tone) * ovx.Lee) * (1 - ovx.fade));

        const double Jc = clamp(yl / sim::kPBlend, 0, 1);
        const bool pencil = (ov_kind && std::strcmp(ov_kind, "pencil") == 0) ||
                            (ov_prev && std::strcmp(ov_prev, "pencil") == 0);
        const bool spinning = vis_turn.has_value();
        std::vector<Vec2> live = shape.ring;
        bool turned = false;
        if (spinning) {
            live = sim::turn_at(shape_i, shape.ring, *vis_turn, R);
            turned = live.size() == shape.ring.size() && spinning;
            if (std::memcmp(live.data(), shape.ring.data(),
                            std::min(live.size(), shape.ring.size()) * sizeof(Vec2)) == 0 &&
                sim::shape_index("bean") != shape_i && sim::shape_index("tablet") != shape_i &&
                sim::shape_index("cloud") != shape_i) {
                turned = false;
                live = shape.ring;
            }
        }
        double face_top = shape.top, face_bottom = shape.bottom;
        if (turned) {
            face_top = 1e300;
            face_bottom = -1e300;
            for (const auto& p : live) {
                if (p.y < face_top) face_top = p.y;
                if (p.y > face_bottom) face_bottom = p.y;
            }
        }
        if (Jc >= 1) {
            const auto& tear = sim::shape_cache(sim::shape_index("teardrop"));
            body = pencil ? closed_spline(sim::overlay_ring(ov_kind, R, tear.ring)) : circle_path;
        } else if (Jc <= 0 && !turned) {
            body = shape.path;
        } else {
            const auto& tear = sim::shape_cache(sim::shape_index("teardrop"));
            auto to = sim::overlay_ring(ov_kind ? ov_kind : ov_prev, R, tear.ring);
            body = closed_spline(Jc <= 0 ? live : lerp_ring(live, to, ease_k2(Jc)));
        }

        const double shrink = 1 - ease_dke(clamp((px_w - 44) / 90, 0, 1));
        const double zCur = sim::overlay_view_zoom(ov_kind, pose_scale);
        const double zPrev = sim::overlay_view_zoom(ov_prev, pose_scale);
        const double zoom = 1 + (zCur * mix + zPrev * (1 - mix) - 1) * yl * shrink;
        const double half = (259.0 / 2.0) / zoom;
        const double mid = -15 + 259.0 / 2.0;
        view_min = mid - half;
        view_size = half * 2;

        const double morphT = clamp(eye_morph.x, 0, 1);
        current_polys(morphT, eye_poly[0], eye_poly[1]);
        if (inten < 0.999) {
            Vec2 idle0[kMaxEyePts], idle1[kMaxEyePts];
            copy_eye(0, 0, idle0);
            copy_eye(0, 1, idle1);
            lerp_poly(idle0, eye_poly[0], generated::kEyePoints, inten, eye_poly[0]);
            lerp_poly(idle1, eye_poly[1], generated::kEyePoints, inten, eye_poly[1]);
        }
        paint_eyes(now, face, face_top, face_bottom, live, turned, shape);
    }

    void paint_eyes(double now, const generated::FaceGeom& face, double top, double bottom,
                    const std::vector<Vec2>& live_ring, bool turned, const ShapeCache& shape) {
        const double R = generated::kRe;
        const double G9e = generated::kG9e;
        const double VJt = generated::kVJt;
        const double pulse = 1 + 0.07 * std::sin(clamp(eye_morph.x, 0, 1) * kPi);
        struct F {
            double x, y, sx, sy, eye, leftDX;
        } $i{face.x, face.y, face.sx * kFaceTune.gap, face.sy * kFaceTune.height,
             face.eye * kFaceTune.size, face.left_dx};
        const double sX = $i.leftDX;
        const bool uniform = true;
        Vec2 cents[2] = {centroid(eye_poly[0], generated::kEyePoints),
                         centroid(eye_poly[1], generated::kEyePoints)};
        double a1 = 0, o1 = 0;
        for (int i = 0; i < generated::kEyePoints; i++) {
            a1 = std::max(a1, std::abs(eye_poly[0][i].x - cents[0].x));
            o1 = std::max(o1, std::abs(eye_poly[1][i].x - cents[1].x));
        }
        const double l1 = std::abs(cents[1].x - (cents[0].x + sX)) * $i.sx;
        const double pre = uniform ? 0 : VJt;
        const double _ee = a1 + o1 > 0.5 ? clamp((l1 - pre) / (a1 + o1), 0.35, 4) : 4;
        const double Uee = (uniform ? 1 : $i.eye) * clamp(sim::shape_eye_scale("blob"), 0.25, 4);
        const double oX = std::min(clamp(eye_scale.x, 0.2, 2) * Uee, _ee / pulse);
        const double Hee = std::min(oX * clamp(kFaceTune.eye_width, 0.2, 3), _ee / pulse);
        const double u1 = oX * clamp(kFaceTune.eye_height, 0.2, 3);
        double cr[9];
        const double posev[3] = {kLoginPose.turn, kLoginPose.tilt, kLoginPose.roll};
        const double homev[3] = {kPoseHome.turn, kPoseHome.tilt, kPoseHome.roll};
        rel_rot(posev, homev, cr);
        const bool overlay_live = overlay.x > 0.001 || std::abs(overlay_turn.t - overlay_turn.x) > 0.01;
        std::optional<double> cyl;
        if (overlay_live) cyl = overlay_turn.x;
        if (vis_turn) cyl = cyl.value_or(0) + *vis_turn;
        const double amt = clamp(notify.x, 0, 1.4);
        const double badge_rad = kBadgeRadius * amt;
        // Top-center, inset enough to stay on the 466 disk, but closer to
        // the face than the panel rim.
        const Vec2 Yl{R, generated::kViewMinY + badge_rad + 52.0};

        auto live_span = [&](double y, double& L, double& Rr) {
            if (turned) span_poly(live_ring.data(), static_cast<int>(live_ring.size()), y, R, L, Rr);
            else span_at_y(shape.span_l, shape.span_r, shape.span_y0, shape.span_y1, y, L, Rr);
        };

        for (int i = 0; i < 2; i++) {
            const Vec2* poly = eye_poly[i];
            const double Gn = cents[i].x, Ti = cents[i].y;
            const double lid = wink_lid(blink.x, now, i);
            const double Ea = Gn + (i == 0 ? sX : 0);
            double Ca = R + $i.x;
            double Wo = (Ea - R) * $i.sx;
            double _c = 1, vre = 1, km = 1, Ree = 0, Fee = 0, zee = 1, Tre = 1;
            bool bre = true;
            double Sre = clamp(R + $i.y + (Ti - R) * $i.sy, top + 2, bottom - 2);
            const bool use3d = true;
            if (use3d) {
                const double xr = (Ea - R) / R;
                const double Fr = (R - Ti) / R;
                double Ia = std::sqrt(std::max(0.0, 1 - xr * xr - Fr * Fr));
                if (Ia == 0) Ia = 0.02;
                const double li = cr[0] * xr + cr[1] * Fr + cr[2] * Ia;
                const double bl = cr[3] * xr + cr[4] * Fr + cr[5] * Ia;
                const double Io = cr[6] * xr + cr[7] * Fr + cr[8] * Ia;
                Wo = li * R * $i.sx;
                Sre = clamp(R + $i.y - bl * R * $i.sy, top + 2, bottom - 2);
                double uo = -Fr * xr, Tl = 1 - Fr * Fr, Zi = -Fr * Ia;
                const double Yo = std::hypot(uo, std::hypot(Tl, Zi));
                if (Yo < 1e-6) {
                    uo = 0;
                    Tl = 0;
                    Zi = 1;
                } else {
                    uo /= Yo;
                    Tl /= Yo;
                    Zi /= Yo;
                }
                const double md = Fr * Zi - Ia * Tl, Oc = Ia * uo - xr * Zi, yu = xr * Tl - Fr * uo;
                const double vm = cr[0] * uo + cr[1] * Tl + cr[2] * Zi;
                const double Hme = cr[3] * uo + cr[4] * Tl + cr[5] * Zi;
                const double Nre = cr[0] * md + cr[1] * Oc + cr[2] * yu;
                const double Ere = cr[3] * md + cr[4] * Oc + cr[5] * yu;
                const double Cre = md, Ha = -Oc, ci = uo, Ys = -Tl;
                const double ku = Cre * Ys - ci * Ha;
                const double ku2 = ku == 0 ? 1e-6 : ku;
                const double Ql = Ys / ku2, Gee = -ci / ku2, bm = -Ha / ku2, Ire = Cre / ku2;
                km = Nre * Ql + vm * bm;
                Fee = Nre * Gee + vm * Ire;
                Ree = -Ere * Ql + -Hme * bm;
                zee = -Ere * Gee + -Hme * Ire;
                _c = std::max(std::hypot(km, Ree), 0.02);
                vre = std::max(std::hypot(Fee, zee), 0.02);
                bre = Io > 0.02;
                Tre = ease_dke(clamp(Io / 0.5, 0, 1));
            }
            if (cyl) {
                double spL, spR;
                live_span(Sre, spL, spR);
                const double rad = std::max((spR - spL) / 2, 12.0);
                Ca = (spL + spR) / 2;
                const double li0 = std::asin(clamp(Wo / rad, -1, 1));
                const double bl0 = li0 + *cyl;
                const double Io0 = std::cos(bl0);
                const double uo0 = std::max(std::cos(li0), 0.02);
                bre = Io0 > 0.02;
                _c = std::max(Io0, 0.02) / uo0;
                Wo = rad * std::sin(bl0);
                Tre = ease_dke(clamp(Io0 / 0.5, 0, 1));
            }
            double Kj = std::sin(now * 42e-5 + i) * 1.4 + std::sin(now * 0.001 + i * 2) * 0.5;
            double Ko = std::sin(now * 58e-5 + i) * 0.9;
            Kj += gaze_x.x + extras.Zr;
            Ko += gaze_y.x + extras.wi;
            const double $ee = clamp(notify.x, 0, 1);
            const double dodge_scale = kBadgeRadius / kBadgeRadiusRef;
            // Original bias was (-10, +7) away from a top-right ring badge.
            // Keep that magnitude ratio, but push away from the current badge.
            if ($ee > 0.01) {
                double away_x = R - Yl.x;
                double away_y = R - Yl.y;
                const double away_len = std::hypot(away_x, away_y);
                if (away_len > 1e-6) {
                    away_x /= away_len;
                    away_y /= away_len;
                } else {
                    away_x = 0;
                    away_y = 1;
                }
                const double mag = std::hypot(10.0, 7.0) * dodge_scale * $ee;
                Kj += away_x * mag;
                Ko += away_y * mag;
            }
            const double Vee = clamp(_c * Hee * pulse, 0.02, 2.4);
            const double _2 = clamp(vre * lid * u1 * pulse, 0.02, 2.4);
            eye_vis[i] = bre && overlay.x < 0.5;
            const bool useTurnOr3d = cyl.has_value() || use3d;
            const double Ume = G9e * _2 + 2;
            const double vl =
                clamp(useTurnOr3d ? Sre + Ko * $i.sy : R + $i.y + (Ti + Ko - R) * $i.sy, top + Ume,
                      bottom - Ume);
            double O2 = -1e300, Xl = 1e300;
            for (int p = 0; p < generated::kEyePoints; p += 2) {
                const double Frp = (poly[p].x - Gn) * Vee;
                double Ia2, li2;
                live_span(vl + (poly[p].y - Ti) * _2, Ia2, li2);
                if (Ia2 - Frp > O2) O2 = Ia2 - Frp;
                if (li2 - Frp < Xl) Xl = li2 - Frp;
            }
            const double xre = Ca + Wo + Kj * $i.sx;
            const double lX = O2 <= Xl ? clamp(xre, O2, Xl) : (O2 + Xl) / 2;
            double dd = lX + (xre - lX) * (1 - Tre);
            double Yj = vl;
            if (notify.x > 0.01) {
                const double xr = kBadgeRadius * clamp(notify.x, 0, 1.4);
                const double Fr = dd - Yl.x, Ia = Yj - Yl.y;
                double li = std::hypot(Fr, Ia);
                if (li == 0) li = 1;
                const double bl = Fr / li, Io = Ia / li;
                const double uo = (i == 0 ? a1 : o1) * Vee;
                const double Tl = std::hypot(uo * bl, G9e * _2 * Io);
                const double Zi = xr + Tl + 5.0 * (kBadgeRadius / kBadgeRadiusRef);
                if (li < Zi) {
                    dd += bl * (Zi - li);
                    Yj += Io * (Zi - li);
                }
            }
            if (use3d) {
                const double FrM = clamp((cyl ? _c : 1) * Hee * pulse, 0.02, 2.4);
                const double IaM = clamp(lid * u1 * pulse, 0.02, 2.4);
                const double liM = km * FrM, blM = Ree * FrM, IoM = Fee * IaM, uoM = zee * IaM;
                eye_xf[i] = Mat3::translate(dd, Yj) * Mat3::from_svg(liM, blM, IoM, uoM, 0, 0) *
                            Mat3::translate(-Gn, -Ti);
            } else {
                eye_xf[i] =
                    Mat3::translate(dd, Yj) * Mat3::scale(Vee, _2) * Mat3::translate(-Gn, -Ti);
            }
        }
        badge_on = amt > 0.01;
        badge_c = Yl;
        badge_r = badge_rad;
        if (badge_on) {
            const double phase = std::sin(now * (2.0 * kPi / 800.0));
            badge_opa = 0.18 + 0.82 * (0.5 + 0.5 * phase);
        } else {
            badge_opa = 1;
        }
    }

    void construct(std::uint32_t s) {
        sim::ensure_shape_cache();
        rng.seed(s);
        seed = s;
        mode = ControlMode::Direct;
        system = SystemState::Nominal;
        cognitive = CognitiveState::Idle;
        affective = AffectiveState::Neutral;
        intensity = 1.f;
        shape_i = sim::shape_index("blob");
        frame = 0;
        t0 = 0;
        last = 0;
        state_at = 0;
        spin = make_spring(0);
        tx = make_spring(0);
        ty = make_spring(0);
        squash = make_spring(1);
        blink = make_spring(1);
        eye_scale = make_spring(1);
        gaze_x = make_spring(0);
        gaze_y = make_spring(0);
        eye_morph = make_spring(1);
        overlay = make_spring(0);
        overlay_mix = make_spring(1);
        notify = make_spring(0);
        hum_dots = make_spring(0);
        shape_spring = make_spring(1);
        overlay_turn = make_spring(0);
        has_spin_turn = false;
        has_from_poly = false;
        blink_q.clear();
        ink.clear();
        sim::particles_clear(particles);
        fx = {};
        fx_eval = {};
        cut_settle_on = false;
        cut_turn = make_spring(0);
        cut_yr = make_spring(0);
        vis_turn.reset();
        vis_yr = 0;
        ov_kind = ov_prev = ov_target = nullptr;
        ov_on = ov_rest = false;
        ov_spin = ov_turn_acc = 0;
        ov_turn_dir = 1;
        recv_dir = -0.7;
        recv_tick = -1;
        time_acc_scaled = 0;
        extras = {};
        pose_scale = sim::pose_scale_of("blob");
        const double R = generated::kRe;
        circle_path = closed_spline(circle_ring(R, sim::kRingN));
        pencil_path = sim::capsule_path(30, 88, R);
        bang_path = sim::taper_path(30, 17, 96, R);
        particles.Re = R;

        // Seed constructor RNG before building initial state
        double lo, hi;
        sim::eye_hold_ms(LegacyState::Idle, lo, hi);
        eye_until = t0 + rng.rand(lo, hi);
        blink_until = t0 + rng.rand(1500, 7000);
        gaze_until = t0 + 800;
        wink_until = t0 + rng.rand(3000, 8000);
        wink_at = -1e9;
        hop_at = -1;
        trick_at = t0 + rng.rand(2500, 5000);
        trick_cycle = static_cast<int>(std::floor(rng.rand(0, 5)));
        ctx = fresh_ctx(t0);
        discard_build_rng();
        apply_set_state(LegacyState::Idle, true);
        paint_snapshot(t0);
        pending_tick = true;
    }

    void flush_pending() {
        if (!pending_tick) return;
        const double now = now_ms();
        double dt = (now - last) / 1000.0;
        if (dt > kMaxOuterDt) dt = kMaxOuterDt;
        last = now;
        tick(now, dt);
        pending_tick = false;
    }

    void step_accumulated() {
        constexpr std::int64_t kScale = 1000000; // us*120 units per 1/120 s step
        constexpr int kMaxSteps = 1200;          // 10 s
        int steps = 0;
        while (time_acc_scaled >= kScale && steps < kMaxSteps) {
            time_acc_scaled -= kScale;
            frame += 1;
            const double now = now_ms();
            // Match the browser loop exactly: its fixed clock is derived from
            // frame * 1000 / 120, then dt is the difference between adjacent
            // timestamps.  The resulting IEEE-754 rounding is observable by
            // springSteps(dt), which occasionally selects two half-steps.
            const double dt = (now - last) / 1000.0;
            last = now;
            tick(now, dt, false);
            pending_tick = false;
            steps++;
        }
        if (steps > 0) paint_snapshot(now_ms());
    }
};

CharacterEngine::CharacterEngine() : CharacterEngine(1) {}
CharacterEngine::CharacterEngine(std::uint32_t seed) : impl_(std::make_unique<Impl>()) {
    impl_->construct(seed);
}
CharacterEngine::~CharacterEngine() = default;
CharacterEngine::CharacterEngine(CharacterEngine&&) noexcept = default;
CharacterEngine& CharacterEngine::operator=(CharacterEngine&&) noexcept = default;

void CharacterEngine::reset(std::uint32_t seed) { impl_->construct(seed); }

bool CharacterEngine::set_state(LegacyState state) { return set_state(state, false); }
bool CharacterEngine::set_state(std::string_view name) { return set_state(name, false); }

bool CharacterEngine::set_state(LegacyState state, bool reset_eyes) {
    impl_->mode = ControlMode::Direct;
    impl_->apply_set_state(state, reset_eyes);
    return true;
}

bool CharacterEngine::play_effect(Effect effect) {
    impl_->play_named_effect(effect);
    return true;
}

bool CharacterEngine::play_effect(std::string_view name) {
    Effect effect{};
    if (!parse_effect(name, effect)) return false;
    return play_effect(effect);
}

void CharacterEngine::play_fireworks() { impl_->play_named_effect(Effect::Fireworks); }
void CharacterEngine::play_spin_trail() { impl_->play_named_effect(Effect::SpinTrail); }
void CharacterEngine::play_spin_down() { impl_->play_named_effect(Effect::SpinDown); }
void CharacterEngine::play_spin_cut() { impl_->play_named_effect(Effect::SpinCut); }
void CharacterEngine::play_ripple() { impl_->play_named_effect(Effect::Ripple); }
void CharacterEngine::play_shake() { impl_->play_named_effect(Effect::Shake); }
void CharacterEngine::play_sparkle() { impl_->play_named_effect(Effect::Sparkle); }
void CharacterEngine::play_hearts() { impl_->play_named_effect(Effect::Hearts); }
void CharacterEngine::play_shockwave() { impl_->play_named_effect(Effect::Shockwave); }
void CharacterEngine::play_hop() { impl_->play_named_effect(Effect::Hop); }
void CharacterEngine::burst_particles() { play_fireworks(); }

bool CharacterEngine::set_state(std::string_view name, bool reset_eyes) {
    LegacyState s;
    if (!parse_legacy_state(name, s)) return false;
    return set_state(s, reset_eyes);
}

void CharacterEngine::set_system_state(SystemState state) {
    const bool pose_changed = impl_->system != state;
    impl_->system = state;
    impl_->apply_resolved(pose_changed || impl_->mode == ControlMode::Direct);
}

void CharacterEngine::set_cognitive_state(CognitiveState state) {
    const auto before = resolve_channels(impl_->system, impl_->cognitive, impl_->affective,
                                         impl_->intensity);
    impl_->cognitive = state;
    if (state != CognitiveState::Capturing) {
        impl_->capture_target = 0;
        impl_->capture_level = 0;
    }
    const auto after =
        resolve_channels(impl_->system, impl_->cognitive, impl_->affective, impl_->intensity);
    impl_->apply_resolved(before.pose != after.pose || impl_->mode == ControlMode::Direct);
}

void CharacterEngine::set_affective_state(AffectiveState state, float intensity) {
    const auto before = resolve_channels(impl_->system, impl_->cognitive, impl_->affective,
                                         impl_->intensity);
    impl_->affective = state;
    impl_->intensity = clampf(intensity, 0.f, 1.f);
    const auto after =
        resolve_channels(impl_->system, impl_->cognitive, impl_->affective, impl_->intensity);
    impl_->apply_resolved(before.pose != after.pose || impl_->mode == ControlMode::Direct);
}

void CharacterEngine::set_capture_level(float level) {
    impl_->capture_target = clampf(level, 0.f, 1.f);
}

void CharacterEngine::update(std::chrono::microseconds delta) {
    const double dus = static_cast<double>(delta.count());
    if (!std::isfinite(dus) || dus < 0) return;
    if (delta.count() == 0) {
        impl_->flush_pending();
        return;
    }
    std::int64_t us = delta.count();
    constexpr std::int64_t kMaxUs = 10000000; // 10 s per call
    if (us > kMaxUs) us = kMaxUs;
    impl_->time_acc_scaled += us * 120;
    constexpr std::int64_t kMaxAcc = kMaxUs * 120;
    if (impl_->time_acc_scaled > kMaxAcc) impl_->time_acc_scaled = kMaxAcc;
    impl_->step_accumulated();
}

void CharacterEngine::render(IRenderer& r) const {
    const Impl& s = *impl_;
    const double R = generated::kRe;
    r.begin_frame();
    r.set_blend_mode(BlendMode::SrcOver);
    r.set_fill_color(kFg);
    r.set_stroke_color(kFg);
    r.set_fill_opacity(1);
    r.set_stroke_opacity(1);
    r.set_stroke_width(1);

    if (s.mode == ControlMode::Resolved && s.system == SystemState::Nominal &&
        s.cognitive == CognitiveState::Capturing) {
        const double level = clamp(s.capture_level, 0.0, 1.0);
        const double t = s.now_ms() / 1000.0;
        const double breath = 0.5 + 0.5 * std::sin(t * 1.7);
        const double amplitude_px = 1.0 + 8.0 * level;
        r.set_fill_opacity(0);
        r.set_stroke_color(kCaptureWave);
        r.set_stroke_width((1.3 + 1.0 * level + 0.2 * breath) / kProductPixelsPerUnit);
        r.set_stroke_opacity(0.20 + 0.10 * breath + 0.48 * level);
        Path ring;
        constexpr int segments = 128;
        for (int segment = 0; segment < segments; ++segment) {
            const double angle = (2.0 * kPi * segment) / segments;
            const double wave = 0.52 * std::sin(3 * angle - t * 1.6) +
                                0.30 * std::sin(5 * angle + t * 1.1) +
                                0.18 * std::sin(2 * angle - t * 0.7);
            // Including stroke, radius stays between 206.75 and 227.25 px.
            const double radius = (217.0 + amplitude_px * wave) / kProductPixelsPerUnit;
            const Vec2 point{R + std::cos(angle) * radius, R + std::sin(angle) * radius};
            if (segment == 0) ring.move_to(point.x, point.y);
            else ring.line_to(point.x, point.y);
        }
        ring.close();
        r.stroke_path(ring);
        r.set_stroke_color(kFg);
        r.set_stroke_opacity(1);
        r.set_fill_opacity(1);
    }

    sim::particles_render_back(s.particles, r);

    // In the browser SVG, overlay glyphs are siblings before the transformed
    // body group. Keeping them in root/viewBox space is essential for morph
    // states whose body group shrinks to an icon-sized circle.
    sim::paint_overlay(r, s.now_ms(), s.state_at, s.ov_kind, s.ov_prev, clamp(s.overlay.x, 0, 1),
                       clamp(s.overlay_mix.x, 0, 1), R, false, s.overlay_at, s.circle_path,
                       s.pencil_path, s.bang_path, s.ink, s.recv_dir, kFg);
    const double hum = clamp(s.hum_dots.x, 0, 1);
    if (hum > 0.01) {
        const auto& sh = sim::shape_cache(s.shape_i);
        for (int i = 0; i < 2; i++) {
            const double Gn = s.ov_spin * 0.85 + i * kPi;
            const double Ti = sh.radius * 1.3;
            const double Ui = std::cos(Gn);
            const double Si = 0.55 + 0.45 * clamp((Ui + 1) / 2, 0, 1);
            r.set_fill_color(kFg);
            r.set_fill_opacity((0.3 + 0.7 * Si) * hum);
            r.draw_circle({R + Ti * std::sin(Gn), R - Ti * 0.38 * std::cos(Gn) - 8}, 7.5 * Si * hum);
        }
    }

    r.save();
    const Mat3 group = Mat3::translate(R + s.g_tx, R + s.g_ty) * Mat3::rotate_deg(s.g_rot) *
                       Mat3::scale(s.g_sx, s.g_sy) * Mat3::translate(-R, -R);
    r.concat_transform(group);
    r.set_fill_opacity(s.g_op);
    r.set_fill_color(kFg);
    r.fill_path(s.body);
    r.push_clip(s.body);
    for (int i = 0; i < 2; i++) {
        if (!s.eye_vis[i]) continue;
        r.save();
        r.concat_transform(s.eye_xf[i]);
        r.set_fill_color(kEyeBg);
        r.set_fill_opacity(1);
        r.draw_polygon(s.eye_poly[i], generated::kEyePoints);
        r.restore();
    }
    r.pop_clip();
    r.restore();
    if (s.badge_on) {
        r.set_fill_color(kBadge);
        r.set_fill_opacity(s.badge_opa);
        r.draw_circle(s.badge_c, s.badge_r);
    }
    sim::particles_render_front(s.particles, r);
    if (s.fx.active) sim::paint_effect(r, s.fx, s.now_ms(), R);
    if (s.mode == ControlMode::Resolved && s.system == SystemState::Nominal) {
        // Fixed product-space hint, outside the body's transform and clip.
        const double y = R + (24.0 - 233.0) / kProductPixelsPerUnit;
        const double t = s.now_ms() / 1000.0;
        r.set_fill_color(kCognitiveHint);
        r.set_fill_opacity(0.85);
        if (s.cognitive == CognitiveState::Thinking || s.cognitive == CognitiveState::Searching ||
            s.cognitive == CognitiveState::Working) {
            for (int i = 0; i < 3; ++i) {
                const double lift = 1.3 * std::sin(t * 3.5 - i * 0.85);
                r.draw_circle({R + (i - 1) * 7.0 / kProductPixelsPerUnit,
                               y + lift / kProductPixelsPerUnit}, 1.5 / kProductPixelsPerUnit);
            }
        } else if (s.cognitive == CognitiveState::Speaking) {
            r.set_stroke_color(kCognitiveHint);
            r.set_stroke_width(1.5 / kProductPixelsPerUnit);
            r.set_stroke_opacity(0.85);
            for (int i = 0; i < 5; ++i) {
                const double x = R + (i - 2) * 4.5 / kProductPixelsPerUnit;
                const double half_height = (1.0 + 3.0 * (0.5 + 0.5 * std::sin(t * 5.0 - i))) /
                                           kProductPixelsPerUnit;
                Path bar;
                bar.move_to(x, y - half_height);
                bar.line_to(x, y + half_height);
                r.stroke_path(bar);
            }
        }
    }
    r.end_frame();
}

FrameInfo CharacterEngine::frame_info() const {
    const Impl& s = *impl_;
    FrameInfo f;
    f.seed = s.seed;
    f.rng_state = s.rng.state();
    f.now_ms = s.now_ms();
    f.frame = s.frame;
    f.mode = s.mode;
    f.legacy_state = s.state;
    f.system = s.system;
    f.cognitive = s.cognitive;
    f.affective = s.affective;
    f.intensity = s.intensity;
    f.capture_level = static_cast<float>(s.capture_level);
    f.pose_state = s.ch.pose;
    f.eye_state = s.ch.eyes;
    f.gaze_state = s.ch.gaze;
    f.trick_state = s.ch.tricks;
    f.overlay_state = s.ch.overlay;
    f.state_name = legacy_state_name(s.state);
    f.overlay_kind = s.ov_kind;
    f.overlay_prev = s.ov_prev;
    f.overlay_on = s.ov_on;
    f.eye_from = s.eye_from;
    f.eye_to = s.eye_to;
    f.eye_idx = s.eye_idx;
    f.eye_stiffness = s.eye_stiff;
    f.spin = dump(s.spin);
    f.tx = dump(s.tx);
    f.ty = dump(s.ty);
    f.squash = dump(s.squash);
    f.blink = dump(s.blink);
    f.eye_scale = dump(s.eye_scale);
    f.gaze_x = dump(s.gaze_x);
    f.gaze_y = dump(s.gaze_y);
    f.eye_morph = dump(s.eye_morph);
    f.overlay = dump(s.overlay);
    f.overlay_mix = dump(s.overlay_mix);
    f.notify = dump(s.notify);
    f.hum_dots = dump(s.hum_dots);
    f.shape_spring = dump(s.shape_spring);
    f.overlay_turn = dump(s.overlay_turn);
    f.pose_scale = s.pose_scale;
    f.group_tx = s.g_tx;
    f.group_ty = s.g_ty;
    f.group_rot = s.g_rot;
    f.group_sx = s.g_sx;
    f.group_sy = s.g_sy;
    f.group_opacity = s.g_op;
    f.extras_turn_active = s.extras.turn.has_value();
    f.extras_turn = s.extras.turn.value_or(0);
    f.trick_kind = s.has_trick ? s.trick.kind : nullptr;
    f.effect_kind = s.fx.active ? effect_name(s.fx.kind) : nullptr;
    f.view_min_x = s.view_min;
    f.view_min_y = s.view_min;
    f.view_width = s.view_size;
    f.view_height = s.view_size;
    RecordingRenderer rec;
    render(rec);
    f.command_hash = rec.command_hash();
    f.command_count = rec.command_count();
    f.body_verb_hash = path_verb_hash(s.body);
    f.body_verb_count = static_cast<int>(s.body.verbs.size());
    f.body_point_count = static_cast<int>(std::min(
        s.body.points.size(), static_cast<std::size_t>(kFrameBodyPointCapacity)));
    for (int i = 0; i < f.body_point_count; ++i) {
        f.body_points[static_cast<std::size_t>(i)] = s.body.points[static_cast<std::size_t>(i)];
    }
    f.particle_count = s.particles.count;
    f.particle_spawn_queue = s.particles.spawn_n;
    f.particle_belt_count = s.particles.belt_n;
    f.particle_info_count = std::min(s.particles.count, 16);
    for (int i = 0; i < f.particle_info_count; ++i) {
        const auto& source = s.particles.parts[i];
        auto& target = f.particles[static_cast<std::size_t>(i)];
        target.orbit = source.orbit;
        target.life = source.life;
        target.ret = source.ret;
        target.lambda = source.orb.lam;
        target.radius = source.orb.rad;
        target.history_count = source.hist_n;
        if (source.hist_n > 0) {
            target.trail_start = {source.hist[0].x, source.hist[0].y};
            const auto& end = source.hist[static_cast<std::size_t>(source.hist_n - 1)];
            target.trail_end = {end.x, end.y};
        }
    }
    return f;
}

} // namespace expression
