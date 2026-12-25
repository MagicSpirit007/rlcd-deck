#include "sim.hpp"

#include <cstring>

namespace expression {
namespace sim {

namespace {

constexpr const char* kPaletteHex[] = {
    "#f9705c", "#5b95f0", "#3fbe86", "#f5b13f", "#9a72ee", "#35c3bd"};
constexpr Color kStarColor{0xf4, 0xc3, 0x4e, 0xff};

double overlay_radius(const char* kind) {
    if (!kind) return 19;
    if (std::strcmp(kind, "dots") == 0) return 22;
    if (std::strcmp(kind, "orbit") == 0) return 19;
    if (std::strcmp(kind, "radar") == 0) return 19;
    if (std::strcmp(kind, "progress") == 0) return 19;
    if (std::strcmp(kind, "gather") == 0) return 19;
    if (std::strcmp(kind, "wave") == 0) return 16;
    if (std::strcmp(kind, "send") == 0) return 20;
    if (std::strcmp(kind, "receive") == 0) return 20;
    if (std::strcmp(kind, "dock") == 0) return 20;
    if (std::strcmp(kind, "ball") == 0) return 18;
    if (std::strcmp(kind, "whirl") == 0) return 15;
    if (std::strcmp(kind, "pencil") == 0) return 17;
    if (std::strcmp(kind, "bang") == 0) return 13;
    if (std::strcmp(kind, "standby") == 0) return 13;
    return 19;
}

double cycle_on_ms(LegacyState s) {
    if (s == LegacyState::Progress) return 2500;
    if (s == LegacyState::Spawning) return 2000;
    return 2500;
}

bool is_cycle_state(LegacyState s) {
    return s == LegacyState::Progress || s == LegacyState::Spawning;
}

double wave_fn(double ze) {
    return 0.42 + 0.29 * std::sin(ze * 0.0021) * std::sin(ze * 0.0034) +
           0.29 * std::sin(ze * 0.0013 + 1.7);
}

struct PencilPose {
    double x, y, wig, rot;
    bool lift;
};

PencilPose pencil_pose(double now, double state_at) {
    const double Pt = now - state_at;
    double mt = std::fmod(Pt / kPencilMs, 1.0);
    if (mt < 0) mt += 1;
    if (mt < 0.68) {
        const double Mt = mt / 0.68;
        const double Lt = Mt * Mt * (3 - 2 * Mt);
        const double yn = clamp(Mt / 0.08, 0, 1) * clamp((1 - Mt) / 0.08, 0, 1);
        return {-54 + 118 * Lt, 26, std::sin(Mt * 24) * 3.2 * yn, 17 + std::sin(Pt * 6e-4) * 1, false};
    }
    const double Dt = ease_k2((mt - 0.68) / 0.32);
    return {64 - 118 * Dt, 26 - 20 * std::sin(Dt * kPi), 0,
            17 - 2 * std::sin(Dt * kPi) + std::sin(Pt * 6e-4) * 1, true};
}

void fill_circle(IRenderer& r, Vec2 c, double rad, Color color, double opacity) {
    r.set_fill_color(color);
    r.set_fill_opacity(opacity);
    r.draw_circle(c, rad);
}

void stroke_circle(IRenderer& r, Vec2 c, double rad, double width, Color color, double opacity) {
    Path p = closed_spline(circle_ring(rad, 48));
    // circle_ring uses R as both center offset and radius; we want center c radius rad
    Path ring;
    const int n = 48;
    for (int i = 0; i <= n; i++) {
        const double t = (static_cast<double>(i) / n) * kPi * 2;
        const double x = c.x + std::cos(t) * rad;
        const double y = c.y + std::sin(t) * rad;
        if (i == 0) ring.move_to(x, y);
        else ring.line_to(x, y);
    }
    ring.close();
    r.set_stroke_color(color);
    r.set_stroke_opacity(opacity);
    r.set_stroke_width(width);
    r.stroke_path(ring);
    (void)p;
}

void fill_with_xf(IRenderer& r, const Path& path, const Mat3& xf, Color color, double opacity) {
    r.save();
    r.concat_transform(xf);
    r.set_fill_color(color);
    r.set_fill_opacity(opacity);
    r.fill_path(path);
    r.restore();
}

Path smooth_line(const std::vector<Vec2>& pts) {
    Path p;
    const int n = static_cast<int>(pts.size());
    if (n <= 0) return p;
    p.move_to(pts[0].x, pts[0].y);
    if (n == 2) {
        p.line_to(pts[1].x, pts[1].y);
        return p;
    }
    for (int Dt = 0; Dt < n - 1; Dt++) {
        const Vec2 Mt = pts[std::max(Dt - 1, 0)];
        const Vec2 Lt = pts[Dt];
        const Vec2 yn = pts[Dt + 1];
        const Vec2 an = pts[std::min(Dt + 2, n - 1)];
        p.cubic_to(Lt.x + (yn.x - Mt.x) / 6, Lt.y + (yn.y - Mt.y) / 6,
                   yn.x - (an.x - Lt.x) / 6, yn.y - (an.y - Lt.y) / 6, yn.x, yn.y);
    }
    return p;
}

} // namespace

double overlay_amount(const char* name, const char* cur, const char* prev, double yl, double mix) {
    if (!name) return 0;
    if (cur && std::strcmp(name, cur) == 0) return yl * mix;
    if (prev && std::strcmp(name, prev) == 0) return yl * (1 - mix);
    return 0;
}

bool is_cycle_state(LegacyState s) {
    return s == LegacyState::Progress || s == LegacyState::Spawning;
}

double cycle_on_ms(LegacyState s) {
    if (s == LegacyState::Progress) return 2500;
    if (s == LegacyState::Spawning) return 2000;
    return 2500;
}

void dots_pulse(double now, double overlay_at, int slot, double yl, bool reduce, double& lift,
                double& pop, double& tone) {
    double Dt = std::fmod((now - overlay_at) / 1400.0 + 0.119, 1.0);
    if (Dt < 0) Dt += 1;
    double Mt = std::abs(Dt - slot / 3.0);
    Mt = std::min(Mt, 1 - Mt);
    const double Lt = reduce ? 1 : std::exp(-(Mt * Mt) / (2 * 0.15 * 0.15));
    const double yn = reduce ? 0 : 1;
    lift = Lt * 9 * yl * yn;
    pop = 1 + yn * (kPop0 + kPop1 * Lt - 1);
    tone = 1 - yn * 0.5 * (1 - Lt);
}

OverlayExtras overlay_extras(double now, double state_at, const char* cur, const char* prev,
                             double yl, double mix, double R, bool reduce, double overlay_at) {
    OverlayExtras o;
    auto kl = [&](const char* n) { return overlay_amount(n, cur, prev, yl, mix); };
    o.Lee = kl("dots");
    double lift = 0, pop = 1, tone = 1;
    dots_pulse(now, overlay_at, 1, yl, reduce, lift, pop, tone);
    o.lift = lift;
    o.pop = pop;
    o.tone = tone;
    double iX = 1;
    if ((cur && std::strcmp(cur, "dots") == 0) || (prev && std::strcmp(prev, "dots") == 0)) {
        iX = 1 + (pop - 1) * (o.Lee / std::max(yl, 0.001));
    }
    const double Fme = kl("receive");
    if (Fme > 0.004) {
        double _t = std::fmod((now - state_at) / kRecvMs, 1.0);
        if (_t < 0) _t += 1;
        const double gn = clamp((_t - 0.58) / 0.34, 0, 1);
        iX *= 1 + 0.11 * std::sin(gn * kPi) * Fme;
    }
    const double zme = kl("send");
    if (zme > 0.004) {
        double _t = std::fmod((now - state_at) / kSendMs, 1.0);
        if (_t < 0) _t += 1;
        const double gn = _t < 0.18 ? -0.06 * std::sin((_t / 0.18) * kPi) : 0;
        const double Gn = _t >= 0.18 && _t < 0.42 ? 0.05 * std::sin(((_t - 0.18) / 0.24) * kPi) : 0;
        iX *= 1 + (gn + Gn) * zme;
    }
    const double qee = kl("bang");
    if (qee > 0.004) iX *= 1 + 0.04 * std::exp(-(std::fmod((now - state_at) / 1000.0, 2.2)) * 5.5) * qee;
    const double c1 = kl("pencil");
    if (c1 > 0.004) {
        const auto _t = pencil_pose(now, state_at);
        o.yre += _t.x * c1;
        o.aX += (_t.y + _t.wig * 0.5) * c1;
        o.wl += _t.rot * c1;
    }
    if (qee > 0.004) o.aX += 58 * qee;
    const double jee = kl("whirl");
    if (jee > 0.004) {
        const double _t = now / 1000.0;
        o.yre += (std::sin(_t * 0.9) * 2 + std::sin(_t * 1.7) * 0.8) * jee;
        o.aX += (std::sin(_t * 1.3) * 2.4 + std::sin(_t * 0.6) * 1.2) * jee;
    }
    const double kre = kl("ball");
    if (kre > 0.004) {
        const double _t = (now - state_at) / 1000.0, gn = 0.62, Gn = 52, Ti = (8 * Gn) / (gn * gn), Ui = 40;
        const double Si = std::sqrt((2 * Ui) / Ti);
        double Ea;
        if (_t < Si) Ea = Ui - 0.5 * Ti * _t * _t;
        else {
            double Ca = std::fmod((_t - Si) / gn, 1.0);
            if (Ca < 0) Ca += 1;
            Ea = 4 * Gn * Ca * (1 - Ca);
        }
        o.aX += (40 - Ea) * kre;
    }
    auto mixR = [&]() {
        if (!cur) return 19.0;
        const double a = overlay_radius(cur);
        const double b = prev ? overlay_radius(prev) : a;
        return a * mix + b * (1 - mix);
    };
    o.A2 = mixR();
    o.wre = (o.A2 / R) * iX;
    const double standby = kl("standby");
    o.fade = standby > 0 ? (0.28 + 0.2 * std::sin(now * 0.0016)) * standby : 0;
    return o;
}

void step_overlay_fx(double now, double state_at, const char* cur, const char* prev, double yl,
                     double mix, double R, std::vector<Vec2>& ink, double& recv_dir, int& recv_tick,
                     Mulberry32& rng) {
    auto kl = [&](const char* n) { return overlay_amount(n, cur, prev, yl, mix); };
    if (kl("receive") > 0.004) {
        const double Dt = now - state_at;
        const int Mt = static_cast<int>(std::floor(Dt / kRecvMs));
        if (Mt != recv_tick) {
            recv_tick = Mt;
            recv_dir = rng.rand(-kPi * 1.25, kPi * 0.25);
        }
    }
    const double ze = kl("pencil");
    if (ze > 0.004) {
        const auto mt = pencil_pose(now, state_at);
        if (ze > 0.6 && !mt.lift) {
            const double x = R + mt.x, y = R + mt.y + mt.wig + 19;
            if (ink.empty() || std::hypot(x - ink.back().x, y - ink.back().y) > 2.4) {
                ink.push_back({x, y});
                if (ink.size() > kMaxInk) ink.erase(ink.begin());
            } else {
                ink.back() = {x, y};
            }
        } else if (!ink.empty()) {
            const int n = std::min(2, static_cast<int>(ink.size()));
            ink.erase(ink.begin(), ink.begin() + n);
        }
    }
}

void paint_overlay(IRenderer& r, double now, double state_at, const char* cur, const char* prev,
                   double yl, double mix, double R, bool reduce, double overlay_at,
                   const Path& circle_path, const Path& pencil_path, const Path& bang_path,
                   const std::vector<Vec2>& ink, double recv_dir, Color fg) {
    auto kl = [&](const char* n) { return overlay_amount(n, cur, prev, yl, mix); };
    auto run = [&](const char* n, auto fn) {
        const double a = kl(n);
        if (a > 0.004) fn(a);
    };

    run("dots", [&](double ze) {
        const double mt[2] = {R - kDotGap, R + kDotGap};
        for (int Dt = 0; Dt < 2; Dt++) {
            const double Lt = clamp((ze - Dt * 0.12) / (1 - Dt * 0.12), 0, 1);
            if (Lt <= 0.004) continue;
            const double yn = ease_rc(Lt), an = ease_y1e(Lt);
            double lift, pop, tone;
            dots_pulse(now, overlay_at, Dt == 0 ? 0 : 2, ze, reduce, lift, pop, tone);
            const double En = (kDotR * yn * pop) / R * 1.02;
            const Mat3 xf = Mat3::translate(R + (mt[Dt] - R) * an, R - lift) * Mat3::scale(En, En) *
                            Mat3::translate(-R, -R);
            fill_with_xf(r, circle_path, xf, fg, yn * tone);
        }
    });

    run("orbit", [&](double ze) {
        const double mt = ease_rc(ze), Mt = 52 * ease_y1e(ze), Lt = 12, yn = now * 0.0017;
        for (int an = 0; an < 5; an++) {
            const double En = yn + (an * kPi * 2) / 5, Zt = std::cos(En);
            const double dn = 0.5 + 0.5 * clamp(Zt, 0, 1);
            fill_circle(r, {R + Mt * std::sin(En), R - Mt * 0.42 * std::cos(En)},
                        std::max(Lt * dn * mt, 0.3), fg, clamp((Zt + 0.4) / 0.6, 0.18, 1) * mt);
        }
    });

    run("radar", [&](double ze) {
        const OverlayExtras ex =
            overlay_extras(now, state_at, cur, prev, yl, mix, R, reduce, overlay_at);
        const double Dt = ease_rc(ze);
        for (int yn = 0; yn < 3; yn++) {
            double Et = std::fmod(now / 1300.0 + yn / 3.0, 1.0);
            if (Et < 0) Et += 1;
            stroke_circle(r, {R, R}, ex.A2 + (104 - ex.A2) * Et, 3.4 * (1 - Et * 0.55), fg,
                          Dt * (1 - Et) * 0.9);
        }
    });

    run("progress", [&](double ze) {
        const double mt = ease_rc(ze), Dt = ease_y1e(ze), Mt = 62;
        const double Lt = clamp((now - overlay_at) / 2500.0, 0, 1);
        const double yn = clamp(Lt / 0.85, 0, 1);
        stroke_circle(r, {R, R}, Mt * Dt, 5, fg, mt * 0.16);
        const double En = Mt * Dt;
        Path arc;
        const int segs = std::max(2, static_cast<int>(std::ceil(yn * 32)));
        for (int i = 0; i <= segs; i++) {
            const double t = -kPi / 2 + (2 * kPi * yn) * (static_cast<double>(i) / segs);
            const double x = R + std::cos(t) * En;
            const double y = R + std::sin(t) * En;
            if (i == 0) arc.move_to(x, y);
            else arc.line_to(x, y);
        }
        r.set_stroke_color(fg);
        r.set_stroke_opacity(mt);
        r.set_stroke_width(5);
        r.stroke_path(arc);
    });

    run("gather", [&](double ze) {
        const double mt = ease_rc(ze), Dt = 2000;
        for (int Mt = 0; Mt < 5; Mt++) {
            const double yn = clamp(((now - overlay_at) / Dt - Mt * 0.09) / 0.62, 0, 1);
            if (yn >= 1) continue;
            const double an = 1 - std::pow(1 - yn, 3), Et = Mt * 2.4 + yn * 2.2, En = 96 * (1 - an);
            fill_circle(r, {R + En * std::cos(Et), R + En * std::sin(Et) * 0.8},
                        9 * (0.5 + 0.5 * an) * mt, fg,
                        mt * clamp(yn * 5, 0, 1) * (1 - an * 0.25));
        }
    });

    run("wave", [&](double ze) {
        const double mt[4] = {-2, -1, 1, 2};
        const double Dt = 44;
        for (int Mt = 0; Mt < 4; Mt++) {
            const double yn = mt[Mt];
            const double an = clamp((ze - std::abs(yn) * 0.1) / (1 - std::abs(yn) * 0.1), 0, 1);
            if (an <= 0.004) continue;
            const double Et = ease_y1e(an);
            const double En = wave_fn(now) * (0.55 + 0.45 * std::sin(now * 0.012 - std::abs(yn) * 1.05));
            const double Zt = (7 + 9 * clamp(En, 0.08, 1)) * ease_rc(an);
            const double dn = 6 * clamp(En, 0, 1) * an;
            if (Mt < 2) {
                const double on = (Zt / R) * 1.02;
                const Mat3 xf = Mat3::translate(R + yn * Dt * Et, R - dn) * Mat3::scale(on, on) *
                                Mat3::translate(-R, -R);
                fill_with_xf(r, circle_path, xf, fg, an);
            } else {
                fill_circle(r, {R + yn * Dt * Et, R - dn}, Zt, fg, an);
            }
        }
    });

    run("send", [&](double ze) {
        const double mt = ease_rc(ze);
        double Dt = std::fmod((now - state_at) / kSendMs, 1.0);
        if (Dt < 0) Dt += 1;
        const double Mtt = clamp((Dt - 0.18) / 0.55, 0, 1), Lt = Mtt * Mtt * (0.4 + 0.6 * Mtt);
        const double yn = 0.74, an = -0.62, Et = 108 * Lt;
        if (Mtt > 0 && Mtt < 1) {
            fill_circle(r, {R + yn * Et, R + an * Et}, 10 * (1 - Lt * 0.55) * mt, fg, mt * (1 - Lt * Lt));
        }
        const double on2 = clamp((Dt - 0.26) / 0.55, 0, 1), bn = on2 * on2 * (0.4 + 0.6 * on2);
        if (Mtt > 0 && on2 > 0 && on2 < 1) {
            const double bi = 108 * bn;
            fill_circle(r, {R + yn * bi, R + an * bi}, 5 * (1 - bn * 0.6) * mt, fg, mt * 0.3 * (1 - bn));
        }
        const double on3 = clamp((Dt - 0.18) / 0.3, 0, 1);
        if (on3 > 0 && on3 < 1) {
            stroke_circle(r, {R, R}, 20 + 34 * ease_rc(on3), 2.8 * (1 - on3), fg, mt * (1 - on3) * 0.8);
        }
    });

    run("receive", [&](double ze) {
        const double mt = ease_rc(ze), Dt = now - state_at;
        double Lt = std::fmod(Dt / kRecvMs, 1.0);
        if (Lt < 0) Lt += 1;
        const double yn = clamp(Lt / 0.6, 0, 1), an = 1 - std::pow(1 - yn, 3);
        const double Et = std::cos(recv_dir), En = std::sin(recv_dir), Zt = 108 * (1 - an);
        if (yn < 1) {
            const double Cn = 18 * std::sin(yn * kPi) * (1 - an * 0.7);
            fill_circle(r, {R + Et * Zt + -En * Cn, R + En * Zt + Et * Cn}, 3.5 + 6.5 * an, fg,
                        mt * clamp(yn * 3.5, 0, 1) * (0.3 + 0.7 * an));
        }
        const double bn2 = clamp((Lt - 0.58) / 0.32, 0, 1);
        if (bn2 > 0 && bn2 < 1) {
            stroke_circle(r, {R, R}, 20 + 26 * ease_rc(bn2), 2.8 * (1 - bn2), fg, mt * (1 - bn2) * 0.8);
        }
    });

    run("dock", [&](double ze) {
        const double mt = ease_rc(ze), Dt = (now - state_at) / 1000.0, Mt = 42, Lt = 1.1;
        for (int yn = 0; yn < 2; yn++) {
            const double Et = clamp((Dt - (0.2 + yn * 1.3)) / 0.9, 0, 1);
            if (Et <= 0) continue;
            const double En = 1 - std::pow(1 - Et, 3);
            const double Zt = now * 0.001 * Lt + yn * kPi;
            const double dn = R + Mt * std::sin(Zt),
                         on = R + Mt * 0.5 * std::cos(Zt) + std::sin(now * 0.003 + yn) * 2;
            const double bn = R - 120 + yn * 30, Cn = R + 95;
            fill_circle(r, {bn + (dn - bn) * En, Cn + (on - Cn) * En}, (7 + 3 * En) * mt, fg,
                        mt * clamp(Et * 4, 0, 1));
        }
    });

    run("pencil", [&](double ze) {
        const auto mt = pencil_pose(now, state_at);
        const double Lt = ((mt.rot - 90) * kPi) / 180.0, yn = 68, an = std::cos(Lt) * yn,
                     Et = std::sin(Lt) * yn;
        const Mat3 xf =
            Mat3::translate(R + (mt.x + an) * ze, R + (mt.y + mt.wig * 0.15 + Et) * ze) *
            Mat3::rotate_deg(mt.rot * ze) * Mat3::scale(ease_rc(ze), ease_rc(ze)) *
            Mat3::translate(-R, -R);
        fill_with_xf(r, pencil_path, xf, fg, clamp(ze * 1.6 - 0.3, 0, 1));
        if (ink.size() >= 2) {
            r.set_stroke_color(fg);
            r.set_stroke_opacity(clamp(ze * 1.2, 0, 1));
            r.set_stroke_width(6);
            r.stroke_path(smooth_line(ink));
        }
    });

    run("bang", [&](double ze) {
        const double Dt = (now - state_at) / 1000.0, Mt = ease_rc(clamp(ze * 1.1, 0, 1));
        const double Lt = std::exp(-((std::fmod(Dt, 2.2)) * 5.5));
        const double yn = std::sin(Dt * 42) * 2.2 * Lt;
        const Mat3 xf = Mat3::translate(0, -26 - (1 - Mt) * 70) *
                        Mat3::translate(R, R - 74) * Mat3::rotate_deg(yn) * Mat3::translate(-R, -(R - 74)) *
                        Mat3::translate(R, R) * Mat3::scale(clamp(ze * 1.2, 0, 1), clamp(ze * 1.2, 0, 1)) *
                        Mat3::translate(-R, -R);
        fill_with_xf(r, bang_path, xf, fg, clamp(ze * 1.5 - 0.2, 0, 1));
    });

    run("standby", [&](double ze) {
        const double mt = ease_rc(ze);
        const double Lt = 0.5 + 0.5 * std::sin(now * 0.0016);
        fill_circle(r, {R, R}, 26 + 7 * Lt, fg, mt * (0.06 + 0.1 * Lt));
        if (ze < 0.995) {
            stroke_circle(r, {R, R}, 104 - 88 * mt, 2.4, fg, (1 - mt) * 0.5);
        }
    });
}

// ---- particles ----

constexpr const char* kPartPalette[] = {
    "#f9705c", "#5b95f0", "#3fbe86", "#f5b13f", "#9a72ee", "#35c3bd"};
constexpr Color kPartStar{0xf4, 0xc3, 0x4e, 0xff};

void ParticleSystem::clear() {
    count = 0;
    plane_n = 0;
    spawn_n = 0;
    spin = 0;
    prev_spin = 0;
    spin_vel = 0;
    seeding = false;
    cooling = false;
    size_scale = 1;
    hue0 = 0;
    belt_n = 4;
    wide = false;
    sustain = false;
    last = -1;
}

Particle* ParticleSystem::alloc() {
        if (count >= kMaxParticles) return nullptr;
        Particle& p = parts[count++];
        p = Particle{};
        p.alive = true;
        return &p;
    }

void ParticleSystem::burst(double W, double H, double G, Mulberry32& rng, double scale) {
        if (count > 120) return;
        const double R = Re;
        for (int Y = 0; static_cast<double>(Y) < W; Y++) {
            Particle* p = alloc();
            if (!p) return;
            const double U = (static_cast<double>(Y) / W) * kPi * 2 + rng.rand(-0.35, 0.35);
            const double ee = rng.rand(96, 116) * scale;
            const double te = rng.rand(170, 360) * H;
            const double ne = -std::sin(U), j = std::cos(U), Z = G * te * 0.2;
            const bool X = rng.next() < 0.18;
            p->x = R + std::cos(U) * ee;
            p->y = R + std::sin(U) * ee;
            p->vx = std::cos(U) * te + ne * Z;
            p->vy = std::sin(U) * te + j * Z - rng.rand(20, 75);
            p->life = 0;
            p->max = rng.rand(0.45, 0.85);
            p->r = X ? rng.rand(4, 7) : rng.rand(3.5, 8);
            p->rot = rng.rand(0, 360);
            p->vr = rng.rand(-260, 260);
            p->star = X;
            p->color = X ? kPartStar : color_hex(kPartPalette[static_cast<int>(rng.next() * 6) % 6]);
            p->round = !X && rng.next() < 0.3;
            p->orbit = false;
        }
    }

void ParticleSystem::make_planes(int W, Mulberry32& rng) {
        const double H = rng.rand(-0.85, 0.85);
        plane_n = W;
        for (int G = 0; G < W && G < 4; G++) {
            planes[G].tilt = rng.rand(0.16, 0.5);
            planes[G].roll = H + (G * kPi) / W + rng.rand(-0.12, 0.12);
        }
        belt_n = W > 1 ? W * 3 : static_cast<int>(std::round(rng.rand(3, 5)));
        hue0 = rng.rand(0, 360);
    }

Vec2 ParticleSystem::project(const Particle::Orbit& W, double H) const {
        const double G = W.rad * std::sin(H), Y = -W.rad * std::cos(H) * std::sin(W.tilt);
        const double U = std::cos(W.roll), ee = std::sin(W.roll);
        return {Re + G * U - Y * ee, Re + G * ee + Y * U};
    }
double ParticleSystem::depth(const Particle::Orbit& W, double H) const {
    return std::cos(H) * std::cos(W.tilt);
}

void ParticleSystem::spawn_belt(double lam, double dir, int i, Mulberry32& rng, double scale) {
        if (count > 110) return;
        if (plane_n == 0) make_planes(1, rng);
        Particle* p = alloc();
        if (!p) return;
        const Plane& Y = planes[i % plane_n];
        p->orbit = true;
        p->x = Re;
        p->y = Re;
        p->life = 0;
        p->max = 9;
        p->r = belt_n <= 3 ? rng.rand(8, 10.5) : belt_n == 4 ? rng.rand(6.6, 8.6) : rng.rand(5.6, 7.4);
        p->rot = rng.rand(0, 360);
        p->vr = rng.rand(-240, 240);
        p->color = color_hex(kPartPalette[static_cast<int>(rng.next() * 6) % 6]);
        p->hue = hue0 + (i * 360.0) / std::max(belt_n, 1) + rng.rand(-14, 14);
        const double hue_span_magnitude = rng.rand(45, 95);
        const double hue_span_sign = rng.next() < 0.5 ? 1 : -1;
        p->hue_span = hue_span_magnitude * hue_span_sign;
        const double hue_vel_magnitude = rng.rand(18, 42);
        const double hue_vel_sign = rng.next() < 0.5 ? 1 : -1;
        p->hue_vel = hue_vel_magnitude * hue_vel_sign;
        p->orb.lam = lam;
        p->orb.lam_vel = dir * rng.rand(0.5, 1.1);
        p->orb.tilt = Y.tilt + rng.rand(-0.04, 0.04);
        p->orb.roll = Y.roll + rng.rand(-0.05, 0.05);
        // Three-plane spin trails are the product's widest particle action. Tighten only
        // that orbit so the 0.82 viewport retains an 8 px circular safety margin.
        const double radial_base = wide ? 108.0 : 116.0;
        const double radial_spread = wide ? 34.0 : 38.0;
        p->orb.rad = scale * radial_base + ((i / std::max(plane_n, 1))) * (radial_spread / std::max(std::ceil(belt_n / static_cast<double>(std::max(plane_n, 1))) - 1, 1.0)) +
                     rng.rand(-1.5, 1.5);
        p->orb.rad_vel = rng.rand(0, 2.5);
        p->orb.follow = rng.rand(0.74, 0.94);
        p->orb.carry = 0;
        p->orb.arc = rng.rand(2.2, 3.4);
        p->hist_n = 0;
        p->ret = 0;
    }

void ParticleSystem::update(double now, double dt, double spin_angle, double size_sc, bool wide_style,
                            bool sustain_belts, Mulberry32& rng, double scale) {
        const double Y = last < 0 ? dt : std::max((now - last) / 1000.0, 0.0);
        last = now;
        size_scale = size_sc;
        spin = spin_angle;
        wide = wide_style;
        sustain = sustain_belts;
        double H = spin - prev_spin;
        if (!std::isfinite(H) || std::abs(H) > 1.2) H = 0;
        prev_spin = spin;
        const bool was = std::abs(spin_vel) >= 0.9;
        spin_vel = dt > 0 ? H / dt : 0;
        const bool now_fast = std::abs(spin_vel) >= 0.9;
        if (!was && now_fast) {
            make_planes(wide ? 3 : 1, rng);
            seeding = false;
            cooling = false;
        }
        if (was && !now_fast) {
            spawn_n = 0;
            cooling = false;
        }
        const double Hv = std::abs(spin_vel);
        bool live = false;
        for (int i = 0; i < count; i++)
            if (parts[i].alive && parts[i].orbit && parts[i].ret < 1) live = true;
        if (sustain && seeding && spawn_n == 0 && Hv >= 0.9 && !live) {
            seeding = false;
            cooling = true;
        }
        if (!seeding && (Hv >= 5 || (sustain && cooling && Hv >= 0.9))) {
            seeding = true;
            cooling = false;
            spawn_n = 0;
            for (int U = 0; U < belt_n && spawn_n < ParticleSystem::kMaxSpawnQueue; U++) {
                spawn[spawn_n++] = SpawnQ{now + U * rng.rand(55, 105), U};
            }
        }
        while (spawn_n && now >= spawn[0].at) {
            SpawnQ U = spawn[0];
            for (int i = 1; i < spawn_n; i++) spawn[i - 1] = spawn[i];
            spawn_n--;
            spawn_belt(spin - rng.rand(0, 0.18), spin_vel >= 0 ? 1 : -1, U.i, rng, scale);
        }

        const bool spinning = std::abs(spin_vel) >= 0.9;
        int w = 0;
        for (int i = 0; i < count; i++) {
            Particle j = parts[i];
            if (!j.alive) continue;
            j.life += j.life > 0 ? Y : dt;
            const double Z = clamp(j.life / j.max, 0, 1);
            if (j.orbit) {
                const bool ce = !spinning || Z > 0.55;
                j.ret = clamp(j.ret + (ce ? Y / 0.5 : -Y / 0.35), 0, 1);
                if (j.ret >= 1) continue;
                Particle::Orbit& ce_o = j.orb;
                if (spinning) {
                    ce_o.carry = spin_vel * ce_o.follow;
                    ce_o.lam += spin_vel * dt * ce_o.follow + ce_o.lam_vel * dt;
                    ce_o.rad += ce_o.rad_vel * dt;
                } else {
                    ce_o.lam += (ce_o.carry + ce_o.lam_vel) * dt;
                    ce_o.carry *= std::exp(-2.6 * dt);
                    ce_o.lam_vel *= std::exp(-2.6 * dt);
                    ce_o.rad += ce_o.rad_vel * dt;
                }
                const Vec2 xe = project(ce_o, ce_o.lam);
                j.x = xe.x;
                j.y = xe.y;
                const double oe = j.hist_n ? j.hist[static_cast<std::size_t>(j.hist_n - 1)].l : ce_o.lam;
                const double ve = ce_o.lam - oe;
                const int ge = std::min(static_cast<int>(std::ceil(std::abs(ve) / 0.09)), 24);
                for (int de = 1; de <= ge; de++) {
                    const double Te = oe + (ve * de) / std::max(ge, 1);
                    const Vec2 Je = project(ce_o, Te);
                    if (j.hist_n == kRibbonHist) {
                        for (int k = 1; k < j.hist_n; ++k) {
                            j.hist[static_cast<std::size_t>(k - 1)] =
                                j.hist[static_cast<std::size_t>(k)];
                        }
                        --j.hist_n;
                    }
                    j.hist[static_cast<std::size_t>(j.hist_n++)] =
                        {Je.x, Je.y, Te, depth(ce_o, Te)};
                }
                if (j.hist_n == 0) {
                    j.hist[0] = {j.x, j.y, ce_o.lam, depth(ce_o, ce_o.lam)};
                    j.hist_n = 1;
                }
                const double ye = ce_o.arc * (1 - j.ret * j.ret * (3 - 2 * j.ret));
                while (j.hist_n > 2 && std::abs(ce_o.lam - j.hist[0].l) > ye) {
                    for (int k = 1; k < j.hist_n; k++) j.hist[static_cast<std::size_t>(k - 1)] = j.hist[static_cast<std::size_t>(k)];
                    j.hist_n--;
                }
                const double excess = std::abs(ce_o.lam - j.hist[0].l) - ye;
                if (j.hist_n >= 2 && excess > 0) {
                    const double clipped_lam =
                        j.hist[0].l + (ce_o.lam >= j.hist[0].l ? excess : -excess);
                    const Vec2 clipped = project(ce_o, clipped_lam);
                    j.hist[0] = {clipped.x, clipped.y, clipped_lam, depth(ce_o, clipped_lam)};
                }
            } else {
                if (j.life >= j.max) continue;
                j.x += j.vx * dt;
                j.y += j.vy * dt;
                const double se = std::pow(0.94, dt * 60);
                j.vx *= se;
                j.vy = j.vy * se + 40 * dt;
                j.rot += j.vr * dt;
            }
            parts[w++] = j;
        }
        count = w;
    }

void ParticleSystem::render(IRenderer& r, bool front_layer) const {
        Path star = parse_svg_path(generated::kStarPath);
        for (int i = 0; i < count; i++) {
            const Particle& j = parts[i];
            if (!j.alive) continue;
            const double Z = clamp(j.life / j.max, 0, 1);
            double X;
            if (j.orbit) X = std::min(1.0, j.life / 0.26);
            else X = Z < 0.1 ? Z / 0.1 : std::pow(1 - (Z - 0.1) / 0.9, 1.7);
            if (j.orbit) {
                if (j.hist_n >= 2) {
                    double length = 0;
                    for (int k = 1; k < j.hist_n; ++k) {
                        length += std::hypot(j.hist[static_cast<std::size_t>(k)].x -
                                                 j.hist[static_cast<std::size_t>(k - 1)].x,
                                             j.hist[static_cast<std::size_t>(k)].y -
                                                 j.hist[static_cast<std::size_t>(k - 1)].y);
                    }
                    const double depth_now = depth(j.orb, j.orb.lam);
                    const double depth_scale = 0.72 + 0.28 * clamp(depth_now, 0, 1);
                    const double birth_t = std::min(j.life / 0.34, 1.0);
                    const double birth = birth_t * birth_t * (3 - 2 * birth_t);
                    const double width = std::max(
                        j.r * depth_scale * 1.7 * size_scale * birth *
                            (1 - 0.72 * j.ret * j.ret),
                        0.5);
                    const double band_width = std::min(width, length * 0.34);
                    Vec2 offsets[kRibbonHist]{};
                    for (int k = 0; k < j.hist_n; ++k) {
                        const int previous = k > 0 ? k - 1 : 0;
                        const int next = k + 1 < j.hist_n ? k + 1 : j.hist_n - 1;
                        double dx = j.hist[static_cast<std::size_t>(next)].x -
                                    j.hist[static_cast<std::size_t>(previous)].x;
                        double dy = j.hist[static_cast<std::size_t>(next)].y -
                                    j.hist[static_cast<std::size_t>(previous)].y;
                        const double tangent = std::hypot(dx, dy);
                        if (tangent > 1e-9) {
                            dx /= tangent;
                            dy /= tangent;
                        }
                        const double taper =
                            (band_width * (0.5 + 0.5 * k / std::max(j.hist_n - 1, 1))) / 2;
                        offsets[k] = {-dy * taper, dx * taper};
                    }
                    const double qe = j.hue + j.hue_vel * j.life;
                    const double opacity = X;
                    LinearGradient gradient;
                    gradient.start = {j.hist[0].x, j.hist[0].y};
                    gradient.end = {j.hist[static_cast<std::size_t>(j.hist_n - 1)].x,
                                    j.hist[static_cast<std::size_t>(j.hist_n - 1)].y};
                    gradient.stop_count = 5;
                    for (int stop = 0; stop < gradient.stop_count; ++stop) {
                        const double position = stop / 4.0;
                        gradient.stops[static_cast<std::size_t>(stop)] = {
                            position,
                            color_hsl(qe + position * j.hue_span, 0.56,
                                      0.56 + 0.11 * position, 1)};
                    }
                    r.set_fill_linear_gradient(gradient);
                    r.set_fill_opacity(opacity);
                    int start = 0;
                    while (start < j.hist_n) {
                        const bool segment_front = j.hist[static_cast<std::size_t>(start)].z >= 0;
                        int end = start;
                        while (end + 1 < j.hist_n &&
                               (j.hist[static_cast<std::size_t>(end + 1)].z >= 0) == segment_front) {
                            ++end;
                        }
                        const int first = std::max(start - 1, 0);
                        const int last_index = std::min(end + 1, j.hist_n - 1);
                        if (segment_front == front_layer && last_index > first) {
                            Path band;
                            for (int k = first; k <= last_index; ++k) {
                                const auto& point = j.hist[static_cast<std::size_t>(k)];
                                const Vec2 offset = offsets[k];
                                if (k == first) band.move_to(point.x + offset.x, point.y + offset.y);
                                else band.line_to(point.x + offset.x, point.y + offset.y);
                            }
                            for (int k = last_index; k >= first; --k) {
                                const auto& point = j.hist[static_cast<std::size_t>(k)];
                                const Vec2 offset = offsets[k];
                                band.line_to(point.x - offset.x, point.y - offset.y);
                            }
                            band.close();
                            r.fill_path(band);
                        }
                        start = end + 1;
                    }
                }
                continue;
            }
            // Burst scraps used to sit in the beige ring behind a 0.68 blob.
            // Full-bleed black face covers that ring, so draw them in front.
            if (!front_layer) continue;
            const double le = j.life / j.max;
            const double ae = std::max(j.r * (1 - le * 0.4), 0.5);
            Color c = j.color;
            if (j.star) {
                const Mat3 xf = Mat3::translate(j.x, j.y) * Mat3::rotate_deg(j.rot) * Mat3::scale(ae, ae);
                r.save();
                r.concat_transform(xf);
                r.set_fill_color(c);
                r.set_fill_opacity(X);
                r.fill_path(star);
                r.restore();
            } else if (j.round) {
                r.set_fill_color(c);
                r.set_fill_opacity(X);
                r.draw_circle({j.x, j.y}, ae);
            } else {
                const double ce = std::hypot(j.vx, j.vy);
                const double xe = std::max(ae * 2, std::min(ce * 0.05, 30.0)), Se = ae * 1.5;
                const double fe = (std::atan2(j.vy, j.vx) * 180) / kPi;
                Vec2 poly[4] = {{-xe / 2, -Se / 2}, {xe / 2, -Se / 2}, {xe / 2, Se / 2}, {-xe / 2, Se / 2}};
                r.save();
                r.concat_transform(Mat3::translate(j.x, j.y) * Mat3::rotate_deg(fe));
                r.set_fill_color(c);
                r.set_fill_opacity(X);
                r.draw_polygon(poly, 4);
                r.restore();
            }
        }
}

void particles_clear(ParticleSystem& ps) { ps.clear(); }
void particles_burst(ParticleSystem& ps, double n, double h, double g, Mulberry32& rng, double scale) {
    ps.burst(n, h, g, rng, scale);
}
void particles_update(ParticleSystem& ps, double now, double dt, double spin, double size_scale,
                      bool wide, bool sustain, Mulberry32& rng, double scale) {
    ps.update(now, dt, spin, size_scale, wide, sustain, rng, scale);
}
void particles_render_back(const ParticleSystem& ps, IRenderer& r) { ps.render(r, false); }
void particles_render_front(const ParticleSystem& ps, IRenderer& r) { ps.render(r, true); }

namespace {

constexpr const char* kFxPalette[] = {
    "#f9705c", "#5b95f0", "#3fbe86", "#f5b13f", "#9a72ee", "#35c3bd"};
constexpr Color kHeartA{0xf9, 0x70, 0x5c, 0xff};
constexpr Color kHeartB{0xff, 0x8f, 0xab, 0xff};
constexpr Color kSparkGold{0xf4, 0xc3, 0x4e, 0xff};
constexpr Color kShockRing{0xf0, 0xee, 0xe8, 0xff};

const Path& cached_star() {
    static const Path path = parse_svg_path(generated::kStarPath);
    return path;
}

const Path& cached_heart() {
    static const Path path = parse_svg_path(
        "M0 -0.52 C0.14 -0.92 0.62 -0.92 0.74 -0.48 C0.86 -0.06 0.40 0.34 0 0.82 "
        "C-0.40 0.34 -0.86 -0.06 -0.74 -0.48 C-0.62 -0.92 -0.14 -0.92 0 -0.52Z");
    return path;
}

void stroke_ring(IRenderer& r, Vec2 c, double rad, double width, Color color, double opacity) {
    if (rad <= 0.4 || opacity <= 0.004 || width <= 0.2) return;
    Path ring;
    const int n = 48;
    for (int i = 0; i <= n; i++) {
        const double t = (static_cast<double>(i) / n) * kPi * 2;
        if (i == 0) ring.move_to(c.x + std::cos(t) * rad, c.y + std::sin(t) * rad);
        else ring.line_to(c.x + std::cos(t) * rad, c.y + std::sin(t) * rad);
    }
    ring.close();
    r.set_stroke_color(color);
    r.set_stroke_opacity(opacity);
    r.set_stroke_width(width);
    r.stroke_path(ring);
}

void fill_star_at(IRenderer& r, Vec2 c, double scale, double rot_deg, Color color, double opacity) {
    if (opacity <= 0.004 || scale <= 0.2) return;
    r.save();
    r.concat_transform(Mat3::translate(c.x, c.y) * Mat3::rotate_deg(rot_deg) *
                       Mat3::scale(scale, scale));
    r.set_fill_color(color);
    r.set_fill_opacity(opacity);
    r.fill_path(cached_star());
    r.restore();
}

void fill_heart_at(IRenderer& r, Vec2 c, double scale, double rot_deg, Color color, double opacity) {
    if (opacity <= 0.004 || scale <= 0.2) return;
    r.save();
    r.concat_transform(Mat3::translate(c.x, c.y) * Mat3::rotate_deg(rot_deg) *
                       Mat3::scale(scale, scale));
    r.set_fill_color(color);
    r.set_fill_opacity(opacity);
    r.fill_path(cached_heart());
    r.restore();
}

double pop_scale(double u) {
    if (u < 0.22) {
        const double t = u / 0.22;
        return lerp(0.42, 1.22, 1 - (1 - t) * (1 - t) * (1 - t));
    }
    if (u < 0.5) {
        const double t = (u - 0.22) / 0.28;
        return lerp(1.22, 1.0, t * t * (3 - 2 * t));
    }
    return 1.0;
}

} // namespace

EffectEval eval_effect(const EffectClip* clip, double now) {
    EffectEval e;
    if (!clip || !clip->active) {
        e.done = true;
        return e;
    }
    const double t = (now - clip->t0) / 1000.0;
    const double dir = clip->dir;
    e.done = false;
    switch (clip->kind) {
    case Effect::Fireworks:
        e.done = t >= 0.85;
        break;
    case Effect::SpinTrail:
    case Effect::SpinDown:
        e.done = t >= 5.3;
        break;
    case Effect::SpinCut:
        e.done = t >= kSpinCutDur;
        break;
    case Effect::Ripple:
        e.done = t >= 1.08;
        break;
    case Effect::Shake: {
        constexpr double dur = 0.58;
        e.done = t >= dur;
        double wave = 0;
        if (t < 0.04) {
            wave = -dir * (t / 0.04);
            e.tx = wave * 6.5;
            e.rot = wave * 2.2;
        } else {
            const double u = t - 0.04;
            const double decay = std::exp(-u * 8.0);
            wave = dir * std::sin(u * 52) * decay;
            e.tx = wave * 9.5;
            e.rot = wave * 3.4;
        }
        e.sy = 1.0 - 0.05 * std::abs(wave);
        e.sx = 2.0 - e.sy;
        break;
    }
    case Effect::Sparkle:
        e.done = t >= 1.42;
        break;
    case Effect::Hearts:
        e.done = t >= 1.68;
        break;
    case Effect::Shockwave: {
        e.done = t >= 0.82;
        double sy = 1;
        if (t < 0.09) {
            const double u = t / 0.09;
            sy = lerp(1.0, 0.94, u * u * (3 - 2 * u));
        } else if (t < 0.28) {
            const double u = (t - 0.09) / 0.19;
            sy = lerp(0.94, 1.06, 1 - std::pow(1 - u, 3));
        } else {
            const double u = clamp((t - 0.28) / 0.54, 0, 1);
            sy = lerp(1.06, 1.0, 1 - (1 - u) * (1 - u));
        }
        e.sy = sy;
        e.sx = 2.0 - sy;
        break;
    }
    case Effect::Hop: {
        e.done = t >= kHopDur;
        constexpr double heights[] = {18.0, 11.0, 6.5, 3.0};
        constexpr double durs[] = {0.5, 0.382, 0.27, 0.177};
        double elapsed = t;
        for (int i = 0; i < 4; ++i) {
            if (elapsed < durs[i]) {
                const double bn = elapsed / durs[i];
                const double apex = 4 * bn * (1 - bn);
                e.ty = -heights[i] * apex;
                e.sy = 1 + 0.09 * apex - 0.11 * (1 - apex);
                e.sx = 2.0 - e.sy;
                break;
            }
            elapsed -= durs[i];
        }
        break;
    }
    }
    return e;
}

void paint_effect(IRenderer& r, const EffectClip& clip, double now, double R) {
    if (!clip.active) return;
    const double t = (now - clip.t0) / 1000.0;
    if (t < 0) return;
    const Vec2 c{R, R};
    // Midpoint of the idle eye pair on the full-bleed disk.
    const Vec2 face{R + 22.0, R - 6.0};

    switch (clip.kind) {
    case Effect::Fireworks:
    case Effect::SpinTrail:
    case Effect::SpinDown:
    case Effect::SpinCut:
        return;
    case Effect::Ripple: {
        r.set_blend_mode(BlendMode::Screen);
        constexpr double delay[3] = {0.0, 0.13, 0.26};
        constexpr const char* colors[3] = {"#5b95f0", "#35c3bd", "#9a72ee"};
        for (int i = 0; i < 3; ++i) {
            const double local = (t - delay[i]) / 0.76;
            if (local <= 0 || local >= 1) continue;
            const double p = 1 - (1 - local) * (1 - local);
            stroke_ring(r, c, lerp(90, 128, p), lerp(5.2, 1.3, local), color_hex(colors[i]),
                        std::pow(1 - local, 1.25) * 0.92);
        }
        r.set_blend_mode(BlendMode::SrcOver);
        break;
    }
    case Effect::Shake: {
        double blush = t < 0.07 ? t / 0.07 : std::exp(-(t - 0.07) * 3.4);
        blush = clamp(blush, 0, 1);
        if (blush < 0.02) break;
        // Anime 照れ線: three parallel cheek hashes per side, outer marks shorter.
        const Color blush_color = color_hex("#f9705c");
        const double dx = -6.4;
        const double dy = 11.0;
        const double seglen = std::hypot(dx, dy);
        const double gap = 5.4;
        const double px = dy / seglen * gap;
        const double py = -dx / seglen * gap;
        const double lens[3] = {0.76, 1.0, 0.76};
        auto paint_hashes = [&](double ox, double oy) {
            for (int i = 0; i < 3; ++i) {
                const double o = static_cast<double>(i - 1);
                const double s = lens[i];
                const double x0 = ox + px * o + dx * (1.0 - s) * 0.5;
                const double y0 = oy + py * o + dy * (1.0 - s) * 0.5;
                Path dash;
                dash.move_to(x0, y0);
                dash.line_to(x0 + dx * s, y0 + dy * s);
                r.set_stroke_color(blush_color);
                r.set_stroke_opacity(blush * 0.96);
                r.set_stroke_width(2.7);
                r.stroke_path(dash);
            }
        };
        paint_hashes(face.x - 58.0, face.y + 8.0);
        paint_hashes(face.x + 72.0, face.y + 8.0);
        break;
    }
    case Effect::Sparkle: {
        constexpr int n = 8;
        for (int i = 0; i < n; ++i) {
            const double salt = clip.salt[i];
            // Cardinals first so both eyes get stars before the diagonals.
            const double delay = (i % 2) * 0.07 + salt * 0.04;
            const double local = (t - delay) / 0.86;
            if (local <= 0 || local >= 1) continue;
            const double ang = -kPi / 2 + (i * kPi * 2) / n + (salt - 0.5) * 0.18 + t * 0.16;
            const double rad_x = 48 + clip.salt[(i + 5) % 16] * 14;
            const double rad_y = 28 + salt * 10;
            const Vec2 p{face.x + std::cos(ang) * rad_x, face.y + std::sin(ang) * rad_y};
            const double fade =
                local < 0.18 ? local / 0.18 : std::pow(1 - (local - 0.18) / 0.82, 1.45);
            const double scale = (5.8 + salt * 3.4) * pop_scale(local);
            const double rot = (salt * 360 - 80) + t * (50 + salt * 70);
            const Color col = (i % 3 == 0) ? kSparkGold : color_hex(kFxPalette[i % 6]);
            fill_star_at(r, p, scale, rot, col, clamp(fade, 0, 1) * 0.96);
            r.set_fill_color(kSparkGold);
            r.set_fill_opacity(clamp(fade, 0, 1) * 0.55);
            r.draw_circle(p, std::max(1.1, scale * 0.12));
        }
        break;
    }
    case Effect::Hearts: {
        constexpr int n = 5;
        for (int i = 0; i < n; ++i) {
            const double salt = clip.salt[i];
            const double delay = i * 0.10 + salt * 0.04;
            const double local = (t - delay) / 1.12;
            if (local <= 0 || local >= 1) continue;
            const double rise = 1 - (1 - local) * (1 - local);
            const double side = (i % 2 == 0) ? -1.0 : 1.0;
            const double x =
                face.x + side * (26 + salt * 14) + std::sin(local * 6.5 + i) * 6;
            const double y = face.y + 28 - rise * 86;
            const double fade =
                local < 0.14 ? local / 0.14 : std::pow(1 - (local - 0.14) / 0.86, 1.3);
            const double scale = (8.0 + salt * 3.6) * pop_scale(std::min(local / 0.5, 1.0));
            const double rot = side * (8 + salt * 10) + std::sin(local * 8 + i) * 7;
            fill_heart_at(r, {x, y}, scale, rot, (i % 2 == 0) ? kHeartA : kHeartB,
                         clamp(fade, 0, 1) * 0.94);
        }
        break;
    }
    case Effect::Shockwave: {
        r.set_blend_mode(BlendMode::Screen);
        if (t >= 0.08 && t < 0.82) {
            const double local = (t - 0.08) / 0.74;
            const double p = 1 - (1 - local) * (1 - local);
            stroke_ring(r, c, lerp(92, 128, p), lerp(5.4, 1.4, local), kShockRing,
                        std::pow(1 - local, 1.2) * 0.95);
            stroke_ring(r, c, lerp(80, 116, p), lerp(2.6, 0.8, local), color_hex("#5b95f0"),
                        std::pow(1 - local, 1.35) * 0.55);
        }
        r.set_blend_mode(BlendMode::SrcOver);
        break;
    }
    case Effect::Hop: {
        const EffectEval ev = eval_effect(&clip, now);
        const double air = clamp(-ev.ty / 18.0, 0, 1);
        if (air < 0.04) break;
        r.save();
        r.concat_transform(Mat3::translate(c.x, 226.0) * Mat3::scale(1.35 + 0.25 * air, 0.20));
        r.set_fill_color(color_rgb(240, 238, 232));
        r.set_fill_opacity(air * 0.38);
        r.draw_circle({0, 0}, 22);
        r.restore();
        break;
    }
    }
}

} // namespace sim
} // namespace expression
