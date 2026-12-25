#include "sim.hpp"

namespace expression {
namespace sim {

PoseOut apply_pose(LegacyState state, double mt, double dt_state, double now, PoseCtx& ctx,
                   int eye_to, double eye_morph_x, double blink_x, Mulberry32& rng) {
    const double pt = 0;
    PoseOut o;
    o.lid = 1;
    o.eye_boost = 1;
    o.spin = pt;
    o.tx = 0;
    o.ty = 0;
    o.squash = 1;

    switch (state) {
    case LegacyState::Sleeping: {
        const double En = std::min(dt_state / 2.0, 1.0);
        const double Zt = std::sin(clamp(dt_state / 0.5, 0, 1) * kPi);
        o.spin = pt + 4 * En + std::sin(mt * 0.25) * 2;
        o.tx = -2 * En;
        o.ty = 8 * En + std::sin(mt * 0.55) * 3 - Zt * 5;
        o.squash = 1 + std::sin(mt * 0.55) * 0.016 + Zt * 0.05;
        int n = 0;
        const int* list = eye_playlist(LegacyState::Sleeping, n);
        bool in_list = false;
        for (int i = 0; i < n; i++) if (list[i] == eye_to) in_list = true;
        if (in_list) {
            o.lid = eye_morph_x > 0.85 ? 1 : 0.08;
        } else if (dt_state < 1.2) {
            const double dn = std::min(1.0, dt_state / 1.0);
            o.lid = std::max(0.08, 1 - dn * (1 + 0.15 * std::sin(dt_state * 6.5)));
        } else {
            o.lid = 0.08;
            if (blink_x < 0.18) ctx.force_sleep_eye = true;
        }
        break;
    }
    case LegacyState::Waking: {
        if (dt_state < 0.5) {
            o.lid = 0.07;
            o.ty = 6;
            ctx.wake_eye = 3;
            ctx.wake_stiff = 12;
        } else if (dt_state < 1.2) {
            o.lid = 1;
            o.eye_boost = 1.12;
            o.ty = -5;
            o.tx = 0;
            o.spin = pt;
            o.squash = 1.04;
            if (!ctx.waking_burst) {
                ctx.want_burst = true;
                // JS keeps this random value as a float: `for (Y = 0; Y < W; Y++)`
                // therefore emits ceil(W) particles while dividing angles by W itself.
                ctx.want_burst_n = rng.rand(9, 13);
                // Product viewport safety: keep the wake burst lively without letting scraps
                // enter the final 8 px of the 466 px round AMOLED at 0.82 scale.
                ctx.want_burst_h = 0.62;
            }
        } else if (dt_state < 2.2) {
            o.ty = 0;
            o.squash = 1;
            ctx.wake_eye = 0;
            ctx.wake_stiff = 7;
            if (dt_state < 1.4) ctx.wake_blink = true;
        } else {
            const double Et = std::min((dt_state - 2.2) / 0.8, 1.0);
            ctx.wake_eye = 0;
            ctx.wake_stiff = 7;
            o.spin = pt + std::sin(Et * kPi * 3) * 6 * (1 - Et);
            o.ty = std::sin(mt * 0.9) * 2;
        }
        break;
    }
    case LegacyState::Idle:
        o.spin = pt + std::sin(mt * 0.5) * 1.5 + std::sin(mt * 0.17) * 0.6;
        o.tx = std::sin(mt * 0.27) * 1;
        o.ty = std::sin(mt * 0.85) * 1.2;
        o.squash = 1 + std::sin(mt * 0.85) * 0.007;
        break;
    case LegacyState::Listening:
        o.spin = pt + 8 + std::sin(mt * 0.5) * 1.5;
        o.tx = 2;
        o.ty = -2 + std::sin(mt * 0.8) * 0.8;
        o.squash = 1.015;
        if (now >= ctx.nod_until) {
            ctx.nod_until = now + rng.rand(1800, 3200);
            ctx.nod_end = now + 380;
        }
        if (now < ctx.nod_end) {
            const double Et = 1 - (ctx.nod_end - now) / 380;
            o.ty += std::sin(Et * kPi) * 4.5;
            o.spin += std::sin(Et * kPi) * 2;
        }
        break;
    case LegacyState::Thinking:
        o.spin = pt - 9 + std::sin(mt * 0.35) * 5;
        o.tx = std::sin(mt * 0.3) * 5;
        o.ty = std::sin(mt * 0.6) * 2.5;
        o.squash = 1;
        break;
    case LegacyState::Searching: {
        const double Et = std::sin(mt * 1.3);
        o.spin = pt + Et * 13;
        o.tx = Et * 7;
        o.ty = std::sin(mt * 1.7) * 3;
        o.squash = 1;
        if (now >= ctx.st_at) {
            ctx.want_pn = true;
            ctx.want_pn_turns = 1;
            ctx.want_pn_dir = rng.sign();
            ctx.st_at = now + rng.rand(4000, 7000);
        }
        break;
    }
    case LegacyState::Working: {
        const double Et = std::sin(mt * kPi * 2 * 1.6);
        o.spin = pt + 4 + Et * 2.5;
        o.tx = 3;
        o.ty = 1.5 + std::max(0.0, Et) * 3;
        o.squash = 1 - std::max(0.0, Et) * 0.02;
        if (now >= ctx.st_at) {
            ctx.want_pn = true;
            ctx.want_pn_turns = 1;
            ctx.want_pn_dir = 1;
            ctx.st_at = now + rng.rand(6000, 9000);
        }
        break;
    }
    case LegacyState::Excited: {
        const double Et = std::fmod(mt * 2.2, 1.0);
        const double En = std::sin(Et * kPi);
        o.ty = -En * 10 + 2;
        o.squash = Et < 0.1 ? 0.92 : Et < 0.3 ? 1.05 : 1;
        o.tx = std::sin(mt * 1.1) * 4;
        o.eye_boost = 1.06;
        o.spin = pt + std::sin(mt * kPi * 2 * 1.1) * 7;
        if (now >= ctx.st_at) {
            ctx.want_pn = true;
            ctx.want_pn_turns = 1;
            ctx.want_pn_dir = rng.sign();
            ctx.st_at = now + rng.rand(2800, 5000);
        }
        break;
    }
    case LegacyState::Surprised: {
        const double Et = std::min(dt_state / 1.2, 1.0);
        o.tx = -4 * (1 - Et);
        o.ty = -8 * (1 - Et);
        o.squash = dt_state < 0.2 ? 1.08 : 1;
        o.eye_boost = 1.15 - Et * 0.08;
        o.spin = pt + std::sin(mt * 11) * 1.5 * (1 - Et);
        break;
    }
    case LegacyState::Suspicious:
        o.spin = pt - 6 + std::sin(mt * 0.3) * 3;
        o.tx = std::sin(mt * 0.25) * -4;
        o.ty = 1 + std::sin(mt * 0.45) * 1.2;
        o.squash = 1;
        o.lid = 0.85;
        if (now >= ctx.impulse_at) {
            ctx.spin_kick = 30;
            ctx.impulse_at = now + rng.rand(4000, 7000);
        }
        break;
    case LegacyState::Angry:
        if (now >= ctx.impulse_at) {
            ctx.angry_shake_until = now + 420;
            ctx.ty_kick = 70;
            ctx.impulse_at = now + rng.rand(1800, 3200);
        }
        o.spin = pt + (now < ctx.angry_shake_until ? std::sin(now * 0.05) * 4.5 : 0);
        o.tx = 0;
        o.ty = 3.5;
        o.squash = 0.975;
        break;
    case LegacyState::Drowsy: {
        o.spin = pt + std::sin(mt * 0.32) * 2.5;
        o.tx = std::sin(mt * 0.2) * 1.5;
        o.ty = 6 + std::sin(mt * 0.36) * 2.2;
        o.squash = 1 + std::sin(mt * 0.36) * 0.022;
        o.lid = 0.34 + std::sin(mt * 0.8) * 0.07;
        if (now >= ctx.nod_until && ctx.slump_at == 0) ctx.slump_at = now;
        if (ctx.slump_at) {
            const double En = (now - ctx.slump_at) / 1000.0;
            const double Zt = 1.7, dn = 0.3, on = 1.5;
            if (En < Zt) {
                const double bn = En / Zt, Cn = bn * bn;
                const double bi = std::sin(bn * kPi * 2.5) * 2.2 * (1 - bn);
                o.ty = 6 + Cn * 19 + bi;
                o.spin = pt + Cn * 10;
                o.lid = 0.34 - Cn * (0.34 - 0.04);
                o.squash = 1 - Cn * 0.045;
            } else if (En < Zt + dn) {
                const double bn = (En - Zt) / dn, Cn = std::sin(bn * kPi);
                o.ty = 25 - Cn * 7;
                o.spin = pt + 10 - Cn * 4;
                o.lid = 0.04 + Cn * 0.42;
            } else if (En < Zt + dn + on) {
                const double bn = (En - Zt - dn) / on;
                const double Cn = 1 - std::pow(1 - bn, 2.2);
                o.ty = 25 - 19 * Cn;
                o.spin = pt + 10 * (1 - Cn);
                o.lid = 0.46 + (0.34 - 0.46) * Cn;
                if (bn > 0.32 && bn < 0.46) o.lid = 0.05;
            } else {
                ctx.slump_at = 0;
                ctx.nod_until = now + rng.rand(1500, 3500);
            }
        }
        break;
    }
    case LegacyState::Happy: {
        const double Et = std::sin(mt * 2.4);
        o.spin = pt + std::sin(mt * 1.2) * 3;
        o.tx = std::sin(mt * 1.1) * 2.5;
        o.ty = -std::abs(Et) * 3;
        o.squash = 1 + Et * 0.02;
        o.eye_boost = 1.05;
        break;
    }
    case LegacyState::Curious:
        o.spin = pt + 10 + std::sin(mt * 0.7) * 6;
        o.tx = std::sin(mt * 0.6) * 5;
        o.ty = -2 + std::sin(mt * 0.9) * 1.5;
        o.squash = 1.01;
        o.eye_boost = 1.08;
        if (now >= ctx.nod_until) {
            ctx.nod_until = now + rng.rand(1600, 2800);
            ctx.nod_end = now + 440;
        }
        if (now < ctx.nod_end) {
            const double Et = 1 - (ctx.nod_end - now) / 440;
            o.tx += std::sin(Et * kPi) * 8;
            o.spin += std::sin(Et * kPi) * 5;
        }
        break;
    case LegacyState::Confused: {
        const double Et = std::sin(mt * 0.8);
        o.spin = pt + Et * 12;
        o.tx = Et * 3;
        o.ty = std::sin(mt * 0.5) * 2;
        o.squash = 1;
        o.lid = 0.9;
        if (now >= ctx.impulse_at) {
            ctx.spin_kick = 22;
            ctx.impulse_at = now + rng.rand(2600, 4200);
        }
        break;
    }
    case LegacyState::Bored:
        o.spin = pt - 3 + std::sin(mt * 0.25) * 4;
        o.tx = std::sin(mt * 0.2) * 4;
        o.ty = 5 + std::sin(mt * 0.35) * 1.5;
        o.squash = 0.99;
        o.lid = 0.6;
        o.eye_boost = 0.98;
        if (now >= ctx.impulse_at) {
            ctx.nod_end = now + 600;
            ctx.impulse_at = now + rng.rand(4000, 7000);
        }
        if (now < ctx.nod_end) {
            const double Et = 1 - (ctx.nod_end - now) / 600;
            o.squash = 1 + std::sin(Et * kPi) * 0.05;
            o.ty += std::sin(Et * kPi) * 3;
        }
        break;
    case LegacyState::Proud:
        o.spin = pt + std::sin(mt * 0.4) * 2.5;
        o.tx = std::sin(mt * 0.35) * 2;
        o.ty = -4 + std::sin(mt * 0.6);
        o.squash = 1.03;
        o.eye_boost = 1.02;
        o.lid = 0.9;
        break;
    case LegacyState::Shy:
        o.spin = pt - 8 + std::sin(mt * 0.5) * 3;
        o.tx = -3 + std::sin(mt * 0.4) * 2;
        o.ty = 3;
        o.squash = 0.98;
        o.eye_boost = 0.95;
        o.lid = 0.85;
        break;
    case LegacyState::Sad:
        o.spin = pt + 3 + std::sin(mt * 0.3) * 2;
        o.tx = std::sin(mt * 0.25) * 1.5;
        o.ty = 7 + std::sin(mt * 0.4);
        o.squash = 0.97;
        o.lid = 0.7;
        o.eye_boost = 0.97;
        break;
    case LegacyState::Laughing: {
        const double Et = std::sin(mt * kPi * 2 * 3.2);
        o.spin = pt + Et * 4;
        o.tx = std::sin(mt * 2) * 2;
        o.ty = -std::abs(Et) * 5;
        o.squash = 1 + Et * 0.03;
        o.lid = 0.7;
        break;
    }
    case LegacyState::Scared:
        o.spin = pt + std::sin(now * 0.04) * 2;
        o.tx = -2 + std::sin(now * 0.05) * 1.5;
        o.ty = 2 + std::sin(mt * 1.5);
        o.squash = 0.97;
        o.eye_boost = 1.12;
        o.lid = 1.05;
        break;
    case LegacyState::Playful:
        o.spin = pt + std::sin(mt * 1.4) * 8;
        o.tx = std::sin(mt * 1.1) * 4;
        o.ty = -std::abs(std::sin(mt * 2.2)) * 3;
        o.squash = 1 + std::sin(mt * 2.2) * 0.015;
        o.eye_boost = 1.06;
        if (now >= ctx.st_at) {
            ctx.want_pn = true;
            ctx.want_pn_turns = 1;
            ctx.want_pn_dir = rng.sign();
            ctx.st_at = now + rng.rand(3500, 6000);
        }
        break;
    case LegacyState::Celebrate:
        o.spin = pt;
        o.tx = 0;
        o.ty = -std::abs(std::sin(mt * 1.6)) * 2.5;
        o.squash = 1;
        o.eye_boost = 1.1;
        o.lid = 1.1;
        break;
    case LegacyState::Dragging: {
        const double En = std::fmod(dt_state, 3.4) / 3.4;
        if (En < 0.12) {
            o.tx = -16;
            o.ty = -22;
            o.spin = pt - 5;
        } else if (En < 0.62) {
            const double dn = (En - 0.12) / 0.5;
            o.tx = -16 + 32 * ease_k2(dn);
            o.ty = -22 + std::sin(mt * 1.4) * 2;
            o.spin = pt + std::sin(mt * 2.6) * 6;
            o.eye_boost = 1.06;
        } else {
            const int cycle = static_cast<int>(std::floor(dt_state / 3.4));
            if (cycle != ctx.drag_cycle) {
                ctx.drag_cycle = cycle;
                ctx.ty_kick = 90;
            }
            o.tx = 16;
            o.ty = 0;
            o.spin = pt;
        }
        o.squash = 1;
        break;
    }
    case LegacyState::Humming:
        o.spin = pt + std::sin(mt * 0.4) * 2;
        o.tx = std::sin(mt * 0.3) * 1.5;
        o.ty = std::sin(mt * 0.7) * 1.5;
        o.squash = 1;
        break;
    case LegacyState::Notifying:
        if (!ctx.notify_pop && dt_state > 0.12) {
            ctx.notify_pop = true;
            ctx.ty_kick = -26;
            ctx.want_blink = true;
        }
        o.eye_boost = 1 + 0.05 * std::exp(-dt_state * 3);
        o.spin = pt + 3;
        o.tx = 2;
        o.ty = -1;
        o.squash = 1;
        break;
    default:
        o.spin = pt;
        o.tx = 0;
        o.ty = 0;
        o.squash = 1;
        break;
    }
    return o;
}

GazeOut next_gaze(LegacyState state, Mulberry32& rng) {
    auto R = [&](double a, double b) { return rng.rand(a, b); };
    auto S = [&]() { return static_cast<double>(rng.sign()); };
    auto go = [](double x, double y, double lo, double hi) {
        GazeOut g;
        g.x = x;
        g.y = y;
        g.hold_lo = lo;
        g.hold_hi = hi;
        return g;
    };
    switch (state) {
    case LegacyState::Idle:
        return go(0, 0, 2500, 5500);
    case LegacyState::Listening: {
        const double x = R(-0.3, 0.3) * 15;
        const double y = R(-0.25, 0.25) * 9;
        return go(x, y, 2200, 4200);
    }
    case LegacyState::Thinking: {
        const double sign = S();
        const double magnitude = R(0.5, 1);
        const double y = -R(0.4, 1) * 9;
        return go(sign * magnitude * 15, y, 1500, 2800);
    }
    case LegacyState::Searching: {
        const double sign = S();
        const double magnitude = R(0.7, 1);
        const double y = R(-1, 1) * 9;
        return go(sign * magnitude * 15, y, 550, 1150);
    }
    case LegacyState::Working: {
        const double x = R(-0.4, 0.4) * 15;
        const double y = R(0.4, 1) * 9;
        return go(x, y, 1200, 2400);
    }
    case LegacyState::Excited: {
        const double x = R(-1, 1) * 15;
        const double y = R(-1, 0.3) * 9;
        return go(x, y, 700, 1400);
    }
    case LegacyState::Surprised:
        return go(0, 0, 1600, 2600);
    case LegacyState::Suspicious: {
        const double sign = S();
        return go(sign * 15, 0.3 * 9, 2200, 4200);
    }
    case LegacyState::Angry: {
        const double x = R(-0.2, 0.2) * 15;
        return go(x, 0.2 * 9, 1800, 3200);
    }
    case LegacyState::Drowsy: {
        const double x = R(-0.4, 0.4) * 15;
        const double y = R(0.4, 1) * 9;
        return go(x, y, 2500, 4500);
    }
    case LegacyState::Happy: {
        const double x = R(-0.7, 0.7) * 15;
        const double y = -R(0, 0.6) * 9;
        return go(x, y, 1800, 3400);
    }
    case LegacyState::Curious: {
        const double sign = S();
        const double magnitude = R(0.6, 1);
        const double y = R(-1, 1) * 9;
        return go(sign * magnitude * 15, y, 950, 1900);
    }
    case LegacyState::Confused: {
        const double sign = S();
        const double magnitude = R(0.5, 1);
        const double y = R(-0.6, 1) * 9;
        return go(sign * magnitude * 15, y, 1100, 2300);
    }
    case LegacyState::Bored: {
        const double sign = S();
        const double magnitude = R(0.7, 1);
        const double y = R(0.4, 0.9) * 9;
        return go(sign * magnitude * 15, y, 3000, 6000);
    }
    case LegacyState::Proud: {
        const double x = R(-0.3, 0.3) * 15;
        const double y = -R(0.3, 0.7) * 9;
        return go(x, y, 2600, 4600);
    }
    case LegacyState::Shy: {
        const double sign = S();
        const double magnitude = R(0.6, 1);
        const double y = R(0.5, 1) * 9;
        return go(sign * magnitude * 15, y, 2000, 4000);
    }
    case LegacyState::Sad: {
        const double x = R(-0.3, 0.3) * 15;
        const double y = R(0.6, 1) * 9;
        return go(x, y, 2800, 5000);
    }
    case LegacyState::Laughing: {
        const double x = R(-0.5, 0.5) * 15;
        const double y = -R(0.2, 0.6) * 9;
        return go(x, y, 800, 1700);
    }
    case LegacyState::Scared: {
        const double sign = S();
        const double magnitude = R(0.7, 1);
        const double y = R(-0.6, 0.6) * 9;
        return go(sign * magnitude * 15, y, 450, 1050);
    }
    case LegacyState::Playful: {
        const double sign = S();
        const double magnitude = R(0.5, 1);
        const double y = -R(0, 0.6) * 9;
        return go(sign * magnitude * 15, y, 900, 1800);
    }
    case LegacyState::Notifying: {
        const bool look = rng.next() < 0.72;
        // Badge is positioned at screen top-center for RLCD visibility.
        return go(0, -(look ? 0.3 : 0.05) * 9, 1200, 2400);
    }
    default: {
        const double x = R(-0.4, 0.4) * 15;
        const double y = R(-0.3, 0.3) * 9;
        return go(x, y, 2500, 5000);
    }
    }
}

} // namespace sim
} // namespace expression
