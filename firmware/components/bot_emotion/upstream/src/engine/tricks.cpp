#include "sim.hpp"

#include <cstring>

namespace expression {
namespace sim {

namespace {
constexpr double kHopH[] = {48, 28, 14, 6};
constexpr double kHopD[] = {0.5, 0.382, 0.27, 0.177};
} // namespace

double hop_y(double hop_at, double now) {
    if (hop_at < 0) return 0;
    const double Et = (now - hop_at) / 1000.0;
    if (Et >= kHopDur) return 1e300; // sentinel null
    double En = 0;
    for (int i = 0; i < 4; i++) {
        if (Et < En + kHopD[i]) {
            const double bn = (Et - En) / kHopD[i];
            return -4 * kHopH[i] * bn * (1 - bn);
        }
        En += kHopD[i];
    }
    return 0;
}

Trick start_trick(const char* kind, Mulberry32& rng, double now) {
    Trick t;
    t.kind = kind;
    t.t0 = now;
    t.dir = static_cast<double>(rng.sign());
    if (std::strcmp(kind, "spinDizzy") == 0) t.turns = std::round(rng.rand(3, 4));
    else if (std::strcmp(kind, "spinWild") == 0) t.turns = 9;
    else t.turns = 1;
    return t;
}

Extras eval_trick(const Trick* trick, double now) {
    Extras e;
    e.done = trick == nullptr;
    if (!trick || !trick->kind) return e;
    const double Et = (now - trick->t0) / 1000.0;
    const double dir = trick->dir;
    const double turns = trick->turns;
    e.done = false;

    if (std::strcmp(trick->kind, "spinDizzy") == 0) {
        const double on = 0.55 + turns * 0.16, bn = 1.5;
        if (Et < on) {
            const double Cn = Et / on;
            e.turn = turns * kPi * 2 * dir * (Cn * Cn);
        } else if (Et < on + bn) {
            const double Cn = Et - on;
            const double bi = std::pow(1 - Cn / bn, 1.3);
            e.Kr = std::sin(Cn * 10) * 17 * dir * bi;
            e.yi = std::cos(Cn * 10) * 10 * dir * bi;
            e.ki = std::sin(Cn * 20) * 3 * bi;
            e.lid_mul = 0.46 + 0.14 * std::sin(Cn * 21);
            e.eye_boost = 1.03;
        } else {
            e.done = true;
        }
    } else if (std::strcmp(trick->kind, "spinWild") == 0) {
        const double ud = 2.3 - 0.3;
        const double Pc = 0.5;
        const double Go = kPi * 2;
        const double $i = 0.24 + 2.3 + 1.25;
        const double gm = (turns * Go + Pc) / (0.3 / 2 + ud + 1.25 / 4);
        if (Et < $i + 1.7) {
            double cr;
            if (Et < 0.24) cr = -Pc * (1 - std::cos((Et / 0.24) * kPi)) / 2;
            else if (Et < 0.24 + 0.3) {
                const double Ua = Et - 0.24;
                cr = -Pc + gm * Ua * Ua / (2 * 0.3);
            } else if (Et < 0.24 + 2.3) cr = -Pc + gm * (0.3 / 2 + (Et - 0.24 - 0.3));
            else if (Et < $i) {
                const double Ua = (Et - 0.24 - 2.3) / 1.25;
                cr = -Pc + gm * (0.3 / 2 + ud) + gm * 1.25 * (1 - std::pow(1 - Ua, 4)) / 4;
            } else {
                cr = turns * Go;
            }
            e.turn = cr * dir;
            double pl = 0;
            if (Et > 0.24 + 2.3) {
                const double Ua = std::min((Et - 0.24 - 2.3) / 1.25, 1.0);
                pl = Ua < 0.4 ? 0 : std::pow((Ua - 0.4) / 0.6, 2);
                if (Et >= $i) pl = std::pow(1 - (Et - $i) / 1.7, 1.6);
            }
            const double Yl = std::max(Et - 0.24 - 2.3, 0.0);
            e.Yr = cr / (turns * Go) * 3 * 360 * dir;
            e.Kr = std::sin(Yl * 9.2) * 11 * dir * pl;
            e.yi = (std::cos(Yl * 9.2) - 1) * 6 * dir * pl;
            e.ki = std::sin(Yl * 18.4) * 2.6 * pl;
            e.Zr = std::sin(Yl * 11.5) * 13 * dir * pl;
            e.wi = (std::cos(Yl * 9) - 1) * 3.5 * pl;
            e.lid_mul = 1.14 - 0.44 * pl + 0.1 * std::sin(Yl * 16) * pl;
            e.eye_boost = 1.12 - 0.09 * pl;
            if (trick->cut > 0 && Et >= trick->cut) e.done = true;
        } else {
            e.done = true;
        }
    } else if (std::strcmp(trick->kind, "spinBounce") == 0) {
        if (Et < 0.7) e.turn = turns * kPi * 2 * dir * ease_k2(Et / 0.7);
        else {
            e.want_hop = true;
            e.done = true;
        }
    }
    return e;
}

Spring make_spin_turn(double turns, double dir) {
    Spring s = make_spring(0);
    s.t = turns * kPi * 2 * dir;
    return s;
}

bool spin_turn_settled(const Spring& s) {
    return std::abs(s.t - s.x) < 0.004 && std::abs(s.v) < 0.015;
}

} // namespace sim
} // namespace expression
