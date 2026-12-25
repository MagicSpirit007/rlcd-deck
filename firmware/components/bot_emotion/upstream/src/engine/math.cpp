#include "expression/math.hpp"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <sstream>

#ifdef ESP_PLATFORM
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#endif

namespace expression {

void Path::clear() {
    verbs.clear();
    points.clear();
}

void Path::move_to(double x, double y) {
    verbs.push_back(PathVerb::Move);
    points.push_back({x, y});
}

void Path::line_to(double x, double y) {
    verbs.push_back(PathVerb::Line);
    points.push_back({x, y});
}

void Path::quad_to(double cx, double cy, double x, double y) {
    verbs.push_back(PathVerb::Quad);
    points.push_back({cx, cy});
    points.push_back({x, y});
}

void Path::cubic_to(double c1x, double c1y, double c2x, double c2y, double x, double y) {
    verbs.push_back(PathVerb::Cubic);
    points.push_back({c1x, c1y});
    points.push_back({c2x, c2y});
    points.push_back({x, y});
}

void Path::close() {
    verbs.push_back(PathVerb::Close);
}

Mat3 Mat3::identity() { return {}; }

Mat3 Mat3::translate(double x, double y) {
    Mat3 m;
    m.e = x;
    m.f = y;
    return m;
}

Mat3 Mat3::rotate_deg(double deg) {
    const double r = deg * kPi / 180.0;
    const double c = std::cos(r);
    const double s = std::sin(r);
    Mat3 m;
    m.a = c;
    m.b = s;
    m.c = -s;
    m.d = c;
    return m;
}

Mat3 Mat3::scale(double sx, double sy) {
    Mat3 m;
    m.a = sx;
    m.d = sy;
    return m;
}

Mat3 Mat3::from_svg(double a, double b, double c, double d, double e, double f) {
    Mat3 m;
    m.a = a;
    m.b = b;
    m.c = c;
    m.d = d;
    m.e = e;
    m.f = f;
    return m;
}

Vec2 Mat3::apply(Vec2 p) const {
    return {a * p.x + c * p.y + e, b * p.x + d * p.y + f};
}

Mat3 operator*(const Mat3& lhs, const Mat3& rhs) {
    Mat3 o;
    o.a = lhs.a * rhs.a + lhs.c * rhs.b;
    o.b = lhs.b * rhs.a + lhs.d * rhs.b;
    o.c = lhs.a * rhs.c + lhs.c * rhs.d;
    o.d = lhs.b * rhs.c + lhs.d * rhs.d;
    o.e = lhs.a * rhs.e + lhs.c * rhs.f + lhs.e;
    o.f = lhs.b * rhs.e + lhs.d * rhs.f + lhs.f;
    return o;
}

Mulberry32::Mulberry32(std::uint32_t seed) { this->seed(seed); }

void Mulberry32::seed(std::uint32_t s) { state_ = s; }

double Mulberry32::next() {
    // Match JS mulberry32: Math.imul is 32-bit; >>> ToUint32. Unsigned wrap is defined
    // and equivalent to the bitwise half of the original.
    std::uint32_t t = (state_ += 0x6d2b79f5u);
    t = (t ^ (t >> 15)) * (t | 1u);
    t ^= t + (t ^ (t >> 7)) * (t | 61u);
    return static_cast<double>(t ^ (t >> 14)) * (1.0 / 4294967296.0);
}

double Mulberry32::rand(double a, double b) { return a + next() * (b - a); }

int Mulberry32::sign() { return next() < 0.5 ? -1 : 1; }

void Mulberry32::discard() { (void)next(); }

double clamp(double n, double a, double b) { return std::min(b, std::max(a, n)); }
float clampf(float n, float a, float b) { return std::min(b, std::max(a, n)); }
double lerp(double a, double b, double t) { return a + (b - a) * t; }
Vec2 lerp_vec(Vec2 a, Vec2 b, double t) { return {lerp(a.x, b.x, t), lerp(a.y, b.y, t)}; }

double ease_k2(double n) {
    return n < 0.5 ? 4.0 * n * n * n : 1.0 - std::pow(-2.0 * n + 2.0, 3.0) / 2.0;
}
double ease_rc(double n) { return 1.0 - std::pow(1.0 - n, 3.0); }
double ease_y1e(double n) {
    return 1.0 + 2.70158 * std::pow(n - 1.0, 3.0) + 1.70158 * std::pow(n - 1.0, 2.0);
}
double ease_dke(double n) { return n * n * (3.0 - 2.0 * n); }
double ease_rn(double n, double bs) {
    return 1.0 - std::exp(std::log(1.0 - n) * 60.0 * bs);
}

Spring make_spring(double x) { return Spring{x, 0, x}; }

void step_spring(Spring& s, double freq, double damp, double dt) {
    s.v += (-2.0 * damp * freq * s.v - freq * freq * (s.x - s.t)) * dt;
    s.x += s.v * dt;
    if (!std::isfinite(s.x) || !std::isfinite(s.v)) {
        s.x = s.t;
        s.v = 0;
    }
}

int spring_steps(double dt) {
    const double n = std::ceil(dt / kDt);
    return static_cast<int>(std::max(1.0, n));
}

void lerp_poly(const Vec2* a, const Vec2* b, int n, double t, Vec2* out) {
    for (int i = 0; i < n; i++) {
        out[i].x = a[i].x + (b[i].x - a[i].x) * t;
        out[i].y = a[i].y + (b[i].y - a[i].y) * t;
    }
}

Vec2 centroid(const Vec2* pts, int n) {
    Vec2 c{0, 0};
    if (n <= 0) return c;
    for (int i = 0; i < n; i++) {
        c.x += pts[i].x;
        c.y += pts[i].y;
    }
    c.x /= static_cast<double>(n);
    c.y /= static_cast<double>(n);
    return c;
}

static bool is_cmd(char c) {
    switch (c) {
    case 'M':
    case 'L':
    case 'C':
    case 'Q':
    case 'A':
    case 'Z':
    case 'm':
    case 'l':
    case 'c':
    case 'q':
    case 'a':
    case 'z':
        return true;
    default:
        return false;
    }
}

static void add_arc(Path& path, double x0, double y0, double rx, double ry, double phi_deg,
                    bool large, bool sweep, double x1, double y1) {
    rx = std::abs(rx);
    ry = std::abs(ry);
    if (rx < 1e-9 || ry < 1e-9) {
        path.line_to(x1, y1);
        return;
    }
    const double phi = phi_deg * kPi / 180.0;
    const double cos_p = std::cos(phi), sin_p = std::sin(phi);
    const double dx = (x0 - x1) / 2.0, dy = (y0 - y1) / 2.0;
    const double x1p = cos_p * dx + sin_p * dy;
    const double y1p = -sin_p * dx + cos_p * dy;
    double lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
    if (lam > 1) {
        const double s = std::sqrt(lam);
        rx *= s;
        ry *= s;
    }
    const double rx2 = rx * rx, ry2 = ry * ry;
    const double num = rx2 * ry2 - rx2 * y1p * y1p - ry2 * x1p * x1p;
    const double den = rx2 * y1p * y1p + ry2 * x1p * x1p;
    double c = (den <= 0) ? 0 : std::sqrt(std::max(0.0, num / den));
    if (large == sweep) c = -c;
    const double cxp = c * rx * y1p / ry;
    const double cyp = -c * ry * x1p / rx;
    const double cx = cos_p * cxp - sin_p * cyp + (x0 + x1) / 2.0;
    const double cy = sin_p * cxp + cos_p * cyp + (y0 + y1) / 2.0;
    auto angle = [](double ux, double uy, double vx, double vy) {
        const double n = std::hypot(ux, uy) * std::hypot(vx, vy);
        if (n < 1e-12) return 0.0;
        const double a = clamp((ux * vx + uy * vy) / n, -1.0, 1.0);
        double ang = std::acos(a);
        if (ux * vy - uy * vx < 0) ang = -ang;
        return ang;
    };
    const double theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
    double dtheta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
    if (!sweep && dtheta > 0) dtheta -= 2 * kPi;
    if (sweep && dtheta < 0) dtheta += 2 * kPi;
    const int segs = std::max(1, static_cast<int>(std::ceil(std::abs(dtheta) / (kPi / 2.0))));
    const double dt = dtheta / segs;
    for (int i = 0; i < segs; i++) {
        const double t0 = theta1 + dt * i;
        const double t1 = t0 + dt;
        const double k = (4.0 / 3.0) * std::tan(dt / 4.0);
        const double cos0 = std::cos(t0), sin0 = std::sin(t0);
        const double cos1 = std::cos(t1), sin1 = std::sin(t1);
        auto pt = [&](double cth, double sth) {
            return Vec2{cos_p * rx * cth - sin_p * ry * sth + cx,
                        sin_p * rx * cth + cos_p * ry * sth + cy};
        };
        const Vec2 p0 = pt(cos0, sin0);
        const Vec2 p1 = pt(cos1, sin1);
        const Vec2 tng0{-rx * sin0, ry * cos0};
        const Vec2 tng1{-rx * sin1, ry * cos1};
        const Vec2 c1{p0.x + (cos_p * tng0.x - sin_p * tng0.y) * k,
                      p0.y + (sin_p * tng0.x + cos_p * tng0.y) * k};
        const Vec2 c2{p1.x - (cos_p * tng1.x - sin_p * tng1.y) * k,
                      p1.y - (sin_p * tng1.x + cos_p * tng1.y) * k};
        path.cubic_to(c1.x, c1.y, c2.x, c2.y, p1.x, p1.y);
    }
}

Path parse_svg_path(std::string_view d) {
    Path path;
    std::vector<std::string> tok;
    tok.reserve(d.size() / 2);
    std::size_t i = 0;
    while (i < d.size()) {
        const char c = d[i];
        if (is_cmd(c)) {
            tok.emplace_back(1, c);
            i++;
            continue;
        }
        if (c == '-' || c == '+' || c == '.' || (c >= '0' && c <= '9')) {
            std::size_t j = i;
            if (d[j] == '+' || d[j] == '-') j++;
            bool seen_dot = false;
            while (j < d.size()) {
                const char h = d[j];
                if (h >= '0' && h <= '9') {
                    j++;
                    continue;
                }
                if (h == '.' && !seen_dot) {
                    seen_dot = true;
                    j++;
                    continue;
                }
                if (h == 'e' || h == 'E') {
                    j++;
                    if (j < d.size() && (d[j] == '+' || d[j] == '-')) j++;
                    while (j < d.size() && d[j] >= '0' && d[j] <= '9') j++;
                    break;
                }
                break;
            }
            tok.emplace_back(d.substr(i, j - i));
            i = j;
            continue;
        }
        i++;
    }

    std::size_t r = 0;
    char cmd = 0;
    auto rd = [&]() -> double {
        if (r >= tok.size()) return 0;
        return std::strtod(tok[r++].c_str(), nullptr);
    };
    double o = 0, l = 0, c0 = 0, u = 0;
    while (r < tok.size()) {
        if (tok[r].size() == 1 && is_cmd(tok[r][0])) {
            cmd = static_cast<char>(std::toupper(static_cast<unsigned char>(tok[r][0])));
            r++;
        }
        if (cmd == 'Z') {
            path.close();
            o = c0;
            l = u;
            continue;
        }
        if (r >= tok.size()) break;
        if (cmd == 'M') {
            o = rd();
            l = rd();
            c0 = o;
            u = l;
            path.move_to(o, l);
            cmd = 'L';
        } else if (cmd == 'L') {
            const double f = rd();
            const double h = rd();
            path.line_to(f, h);
            o = f;
            l = h;
        } else if (cmd == 'Q') {
            const double f = rd(), h = rd(), y = rd(), k = rd();
            path.quad_to(f, h, y, k);
            o = y;
            l = k;
        } else if (cmd == 'C') {
            const double f = rd(), h = rd(), y = rd(), k = rd(), v = rd(), b = rd();
            path.cubic_to(f, h, y, k, v, b);
            o = v;
            l = b;
        } else if (cmd == 'A') {
            const double rx = rd(), ry = rd(), phi = rd();
            const double large = rd(), sweep = rd(), x = rd(), y = rd();
            add_arc(path, o, l, rx, ry, phi, large != 0, sweep != 0, x, y);
            o = x;
            l = y;
        } else {
            r++;
        }
    }
    return path;
}

void flatten_path(const Path& path, std::vector<Vec2>& out, double step) {
    out.clear();
    double o = 0, l = 0, c0 = 0, u = 0;
    std::size_t pi = 0;
    auto subdiv = [&](auto f, double h) {
        const int y = std::max(2, static_cast<int>(std::ceil(h / step)));
        for (int k = 1; k <= y; k++) out.push_back(f(static_cast<double>(k) / static_cast<double>(y)));
    };
    for (PathVerb v : path.verbs) {
        if (v == PathVerb::Move) {
            o = path.points[pi].x;
            l = path.points[pi].y;
            c0 = o;
            u = l;
            out.push_back(path.points[pi]);
            pi++;
        } else if (v == PathVerb::Line) {
            const double f = path.points[pi].x;
            const double h = path.points[pi].y;
            pi++;
            const double len = std::hypot(f - o, h - l);
            subdiv([&](double y) { return Vec2{o + (f - o) * y, l + (h - l) * y}; }, len);
            o = f;
            l = h;
        } else if (v == PathVerb::Quad) {
            const double f = path.points[pi].x, h = path.points[pi].y;
            const double y = path.points[pi + 1].x, k = path.points[pi + 1].y;
            pi += 2;
            const double v0 = o, b = l;
            const double len = std::hypot(f - o, h - l) + std::hypot(y - f, k - h);
            subdiv(
                [&](double x) {
                    const double N = 1.0 - x;
                    return Vec2{N * N * v0 + 2 * N * x * f + x * x * y,
                                N * N * b + 2 * N * x * h + x * x * k};
                },
                len);
            o = y;
            l = k;
        } else if (v == PathVerb::Cubic) {
            const double f = path.points[pi].x, h = path.points[pi].y;
            const double y = path.points[pi + 1].x, k = path.points[pi + 1].y;
            const double v0 = path.points[pi + 2].x, b = path.points[pi + 2].y;
            pi += 3;
            const double x0 = o, N0 = l;
            const double len =
                std::hypot(f - o, h - l) + std::hypot(y - f, k - h) + std::hypot(v0 - y, b - k);
            subdiv(
                [&](double E) {
                    const double A = 1.0 - E;
                    return Vec2{
                        A * A * A * x0 + 3 * A * A * E * f + 3 * A * E * E * y + E * E * E * v0,
                        A * A * A * N0 + 3 * A * A * E * h + 3 * A * E * E * k + E * E * E * b};
                },
                len);
            o = v0;
            l = b;
        } else if (v == PathVerb::Close) {
            const double dist = std::hypot(c0 - o, u - l);
            if (dist > 0.01) {
                subdiv([&](double f) { return Vec2{o + (c0 - o) * f, l + (u - l) * f}; }, dist);
            }
            o = c0;
            l = u;
        }
    }
}

std::vector<Vec2> flatten_svg(std::string_view d, double step) {
    std::vector<Vec2> out;
    flatten_path(parse_svg_path(d), out, step);
    return out;
}

void build_span_tables(const std::vector<Vec2>& pts, double re, int bins,
                       std::vector<double>& left, std::vector<double>& right,
                       double& y0, double& y1) {
    y0 = 1e300;
    y1 = -1e300;
    for (const auto& m : pts) {
        if (m.y < y0) y0 = m.y;
        if (m.y > y1) y1 = m.y;
    }
    const double r = y1 - y0;
    left.assign(static_cast<std::size_t>(bins), re);
    right.assign(static_cast<std::size_t>(bins), re);
    if (pts.empty() || r == 0 || bins <= 0) return;
    for (int m = 0; m < bins; m++) {
        const double f = y0 + r * (static_cast<double>(m) + 0.5) / static_cast<double>(bins);
        double h = -1e300, y = 1e300;
        for (std::size_t b = 0; b < pts.size(); b++) {
            const Vec2 x = pts[b];
            const Vec2 N = pts[(b + 1) % pts.size()];
            if ((x.y <= f) == (N.y <= f)) continue;
            const double E = x.x + (N.x - x.x) * (f - x.y) / (N.y - x.y);
            if (E <= re) {
                if (E > h) h = E;
            } else if (E < y) {
                y = E;
            }
        }
        left[static_cast<std::size_t>(m)] = std::isfinite(h) ? h : re;
        right[static_cast<std::size_t>(m)] = std::isfinite(y) ? y : re;
    }
}

void span_at_y(const std::vector<double>& left, const std::vector<double>& right,
               double y0, double y1, double y, double& lo, double& hi) {
    const int e = static_cast<int>(left.size());
    const double r = y1 - y0;
    if (e <= 0 || r == 0) {
        lo = hi = 0;
        return;
    }
    const double yy = clamp((y - y0) / r * static_cast<double>(e) - 0.5, 0, static_cast<double>(e - 1));
    const int k = static_cast<int>(std::floor(yy));
    const double v = yy - static_cast<double>(k);
    const int b = std::min(k + 1, e - 1);
    lo = left[static_cast<std::size_t>(k)] + (left[static_cast<std::size_t>(b)] - left[static_cast<std::size_t>(k)]) * v;
    hi = right[static_cast<std::size_t>(k)] +
         (right[static_cast<std::size_t>(b)] - right[static_cast<std::size_t>(k)]) * v;
}

void span_poly(const Vec2* n, int count, double e, double re, double& t, double& s) {
    t = -1e300;
    s = 1e300;
    bool found_left = false;
    bool found_right = false;
    if (count <= 0) {
        t = s = re;
        return;
    }
    for (int r = 0; r < count; r++) {
        const Vec2 i = n[r];
        const Vec2 o = n[(r + 1) % count];
        if ((i.y <= e) == (o.y <= e)) continue;
        const double l = i.x + (o.x - i.x) * (e - i.y) / (o.y - i.y);
        if (l <= re) {
            if (l > t) t = l;
            found_left = true;
        } else {
            if (l < s) s = l;
            found_right = true;
        }
    }
    if (!found_left) t = re;
    if (!found_right) s = re;
}

void rot3(double turn, double tilt, double roll, double out[9]) {
    const double d = kPi / 180.0;
    const double Ui = std::cos(turn * d), Si = std::sin(turn * d);
    const double Ea = std::cos(tilt * d), Ca = std::sin(tilt * d);
    const double Wo = std::cos(roll * d), _c = std::sin(roll * d);
    out[0] = Wo * Ui - _c * Ca * Si;
    out[1] = -_c * Ea;
    out[2] = Wo * Si + _c * Ca * Ui;
    out[3] = _c * Ui + Wo * Ca * Si;
    out[4] = Wo * Ea;
    out[5] = _c * Si - Wo * Ca * Ui;
    out[6] = -Ea * Si;
    out[7] = Ca;
    out[8] = Ea * Ui;
}

void rel_rot(const double pose[3], const double home[3], double out[9]) {
    double gn[9], Gn[9];
    rot3(pose[0], pose[1], pose[2], gn);
    rot3(home[0], home[1], home[2], Gn);
    out[0] = gn[0] * Gn[0] + gn[1] * Gn[1] + gn[2] * Gn[2];
    out[1] = gn[0] * Gn[3] + gn[1] * Gn[4] + gn[2] * Gn[5];
    out[2] = gn[0] * Gn[6] + gn[1] * Gn[7] + gn[2] * Gn[8];
    out[3] = gn[3] * Gn[0] + gn[4] * Gn[1] + gn[5] * Gn[2];
    out[4] = gn[3] * Gn[3] + gn[4] * Gn[4] + gn[5] * Gn[5];
    out[5] = gn[3] * Gn[6] + gn[4] * Gn[7] + gn[5] * Gn[8];
    out[6] = gn[6] * Gn[0] + gn[7] * Gn[1] + gn[8] * Gn[2];
    out[7] = gn[6] * Gn[3] + gn[7] * Gn[4] + gn[8] * Gn[5];
    out[8] = gn[6] * Gn[6] + gn[7] * Gn[7] + gn[8] * Gn[8];
}

std::vector<Vec2> circle_ring(double R, int n) {
    std::vector<Vec2> out(static_cast<std::size_t>(n));
    for (int e = 0; e < n; e++) {
        const double t = (static_cast<double>(e) / static_cast<double>(n)) * kPi * 2.0;
        out[static_cast<std::size_t>(e)] = {R + std::cos(t) * R, R + std::sin(t) * R};
    }
    return out;
}

std::vector<Vec2> polar_ring(const std::vector<Vec2>& pts, double R, int n) {
    std::vector<Vec2> out(static_cast<std::size_t>(n));
    if (pts.empty()) return circle_ring(R, n);
    for (int t = 0; t < n; t++) {
#ifdef ESP_PLATFORM
        // Building the generated shape cache is deliberately CPU-heavy.  On
        // ESP32 this runs during app startup, so periodically block for one
        // scheduler tick to let both idle tasks feed the task watchdog.
        if (t != 0 && (t & 7) == 0) vTaskDelay(1);
#endif
        const double s = (static_cast<double>(t) / static_cast<double>(n)) * kPi * 2.0;
        const double r = std::cos(s), i = std::sin(s);
        double o = 0;
        for (std::size_t l = 0; l < pts.size(); l++) {
            const Vec2 c = pts[l];
            const Vec2 u = pts[(l + 1) % pts.size()];
            const double d = c.x - R, m = c.y - R, f = u.x - R, h = u.y - R;
            const double y = (f - d) * i - (h - m) * r;
            if (std::abs(y) < 1e-9) continue;
            const double k = (d * i - m * r) / -y;
            if (k < 0 || k > 1) continue;
            const double v = (d + (f - d) * k) * r + (m + (h - m) * k) * i;
            if (v > o) o = v;
        }
        out[static_cast<std::size_t>(t)] = {R + r * o, R + i * o};
    }
    return out;
}

std::vector<Vec2> rotate_ring(const std::vector<Vec2>& n, double e, double R) {
    const int t = static_cast<int>(n.size());
    std::vector<Vec2> out(n.size());
    if (t == 0) return out;
    const double s = (e / static_cast<double>(t)) * kPi * 2.0;
    const double r = std::cos(s), i = std::sin(s);
    const int shift = static_cast<int>(std::lround(e));
    for (int l = 0; l < t; l++) {
        int idx = ((l - shift) % t + t) % t;
        const Vec2 p = n[static_cast<std::size_t>(idx)];
        const double d = p.x - R, m = p.y - R;
        out[static_cast<std::size_t>(l)] = {R + d * r - m * i, R + d * i + m * r};
    }
    return out;
}

std::vector<Vec2> lerp_ring(const std::vector<Vec2>& a, const std::vector<Vec2>& b, double t) {
    const std::size_t n = std::min(a.size(), b.size());
    std::vector<Vec2> out(n);
    for (std::size_t i = 0; i < n; i++) out[i] = lerp_vec(a[i], b[i], t);
    return out;
}

Path closed_spline(const std::vector<Vec2>& pts) {
    Path p;
    const int e = static_cast<int>(pts.size());
    if (e <= 0) return p;
    p.move_to(pts[0].x, pts[0].y);
    for (int s = 0; s < e; s++) {
        const Vec2 r = pts[static_cast<std::size_t>((s - 1 + e) % e)];
        const Vec2 i = pts[static_cast<std::size_t>(s)];
        const Vec2 o = pts[static_cast<std::size_t>((s + 1) % e)];
        const Vec2 l = pts[static_cast<std::size_t>((s + 2) % e)];
        p.cubic_to(i.x + (o.x - r.x) / 6.0, i.y + (o.y - r.y) / 6.0,
                   o.x - (l.x - i.x) / 6.0, o.y - (l.y - i.y) / 6.0, o.x, o.y);
    }
    p.close();
    return p;
}

Path poly_path(const Vec2* pts, int n) {
    Path p;
    if (n <= 0) return p;
    p.move_to(pts[0].x, pts[0].y);
    for (int i = 1; i < n; i++) p.line_to(pts[i].x, pts[i].y);
    p.close();
    return p;
}

static int hex_nibble(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return 10 + c - 'a';
    if (c >= 'A' && c <= 'F') return 10 + c - 'A';
    return 0;
}

Color color_hex(std::string_view hex, std::uint8_t alpha) {
    if (!hex.empty() && hex[0] == '#') hex.remove_prefix(1);
    Color c;
    c.a = alpha;
    if (hex.size() >= 6) {
        c.r = static_cast<std::uint8_t>((hex_nibble(hex[0]) << 4) | hex_nibble(hex[1]));
        c.g = static_cast<std::uint8_t>((hex_nibble(hex[2]) << 4) | hex_nibble(hex[3]));
        c.b = static_cast<std::uint8_t>((hex_nibble(hex[4]) << 4) | hex_nibble(hex[5]));
    }
    return c;
}

Color color_rgb(std::uint8_t r, std::uint8_t g, std::uint8_t b, std::uint8_t a) {
    return Color{r, g, b, a};
}

Color color_hsl(double h, double s, double l, double alpha) {
    h = std::fmod(h, 360.0);
    if (h < 0) h += 360.0;
    s = clamp(s, 0, 1);
    l = clamp(l, 0, 1);
    const double c = (1.0 - std::abs(2.0 * l - 1.0)) * s;
    const double hp = h / 60.0;
    const double x = c * (1.0 - std::abs(std::fmod(hp, 2.0) - 1.0));
    double r = 0, g = 0, b = 0;
    if (hp < 1) {
        r = c;
        g = x;
    } else if (hp < 2) {
        r = x;
        g = c;
    } else if (hp < 3) {
        g = c;
        b = x;
    } else if (hp < 4) {
        g = x;
        b = c;
    } else if (hp < 5) {
        r = x;
        b = c;
    } else {
        r = c;
        b = x;
    }
    const double m = l - c / 2.0;
    auto q = [&](double v) {
        return static_cast<std::uint8_t>(clamp(std::round((v + m) * 255.0), 0, 255));
    };
    return Color{q(r), q(g), q(b), static_cast<std::uint8_t>(clamp(std::round(alpha * 255.0), 0, 255))};
}

std::uint64_t fnv1a64(std::string_view s) {
    return fnv1a64_add(14695981039346656037ull, s);
}

std::uint64_t fnv1a64_add(std::uint64_t h, std::string_view s) {
    for (unsigned char c : s) {
        h ^= static_cast<std::uint64_t>(c);
        h *= 1099511628211ull;
    }
    return h;
}

} // namespace expression
