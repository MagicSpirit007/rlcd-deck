#include "sim.hpp"

#include <cstdio>
#include <cstring>

#ifdef ESP_PLATFORM
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#endif

namespace expression {
namespace sim {

namespace {

ShapeCache g_shapes[generated::kShapeCount];
std::vector<Vec2> g_tear_ring;
bool g_ready = false;

double belt_of(const std::vector<Vec2>& ring, double R) {
    double top = 1e300, bot = -1e300;
    for (const auto& p : ring) {
        if (p.y < top) top = p.y;
        if (p.y > bot) bot = p.y;
    }
    double m = 0;
    for (double y = top; y <= bot; y += 2) {
        double L, Right;
        span_poly(ring.data(), static_cast<int>(ring.size()), y, R, L, Right);
        const double half = (Right - L) / 2;
        if (half > m) m = half;
    }
    return m;
}

// Overlay FX uses a dedicated path flattener tuned for polar-ring sampling.
// Keep span tables on the full math flattener, and build FX rings consistently.
void flatten_fx_path(const Path& path, std::vector<Vec2>& out, double step) {
    out.clear();
    double x = 0, y = 0, start_x = 0, start_y = 0;
    std::size_t point_index = 0;
    auto subdivide = [&](auto sample, double length) {
        const int count = std::max(2, static_cast<int>(std::ceil(length / step)));
        for (int i = 1; i <= count; ++i) {
            out.push_back(sample(static_cast<double>(i) / static_cast<double>(count)));
        }
    };
    for (const PathVerb verb : path.verbs) {
        if (verb == PathVerb::Move) {
            x = path.points[point_index].x;
            y = path.points[point_index].y;
            start_x = x;
            start_y = y;
            out.push_back(path.points[point_index++]);
        } else if (verb == PathVerb::Line) {
            const Vec2 end = path.points[point_index++];
            const double old_x = x, old_y = y;
            subdivide([&](double t) {
                return Vec2{old_x + (end.x - old_x) * t, old_y + (end.y - old_y) * t};
            }, std::hypot(end.x - old_x, end.y - old_y));
            x = end.x;
            y = end.y;
        } else if (verb == PathVerb::Quad) {
            // Match fx.js: the command is unhandled, so its four numbers are
            // skipped one by one and the current point is not updated.
            point_index += 2;
        } else if (verb == PathVerb::Cubic) {
            const Vec2 c1 = path.points[point_index++];
            const Vec2 c2 = path.points[point_index++];
            const Vec2 end = path.points[point_index++];
            const double old_x = x, old_y = y;
            const double length = std::hypot(c1.x - old_x, c1.y - old_y) +
                                  std::hypot(c2.x - c1.x, c2.y - c1.y) +
                                  std::hypot(end.x - c2.x, end.y - c2.y);
            subdivide([&](double t) {
                const double a = 1 - t;
                return Vec2{
                    a * a * a * old_x + 3 * a * a * t * c1.x + 3 * a * t * t * c2.x + t * t * t * end.x,
                    a * a * a * old_y + 3 * a * a * t * c1.y + 3 * a * t * t * c2.y + t * t * t * end.y,
                };
            }, length);
            x = end.x;
            y = end.y;
        } else if (verb == PathVerb::Close) {
            const double length = std::hypot(start_x - x, start_y - y);
            if (length > 0.01) {
                const double old_x = x, old_y = y;
                subdivide([&](double t) {
                    return Vec2{old_x + (start_x - old_x) * t, old_y + (start_y - old_y) * t};
                }, length);
            }
            x = start_x;
            y = start_y;
        }
    }
}

} // namespace

void ensure_shape_cache() {
    if (g_ready) return;
    const double R = generated::kRe;
    for (int i = 0; i < generated::kShapeCount; i++) {
        ShapeCache& s = g_shapes[i];
        const auto& g = generated::kShapes[static_cast<std::size_t>(i)];
        s.name = g.name;
        s.path = parse_svg_path(g.path);
        flatten_path(s.path, s.flat, 4);
        std::vector<Vec2> fx_flat;
        flatten_fx_path(s.path, fx_flat, 4);
        s.ring = polar_ring(fx_flat, R, kRingN);
        build_span_tables(s.flat, R, kSpanBins, s.span_l, s.span_r, s.span_y0, s.span_y1);
        s.face = g.face;
        s.radius = g.radius;
        s.tilt = g.tilt_scale;
        s.top = g.top;
        s.bottom = g.bottom;
        s.belt = belt_of(s.ring, R);
#ifdef ESP_PLATFORM
        // Keep startup cooperative between generated shapes as well as inside
        // polar_ring().  The desktop build remains byte-for-byte equivalent.
        vTaskDelay(1);
#endif
    }
    const int tear_i = shape_index("teardrop");
    g_tear_ring = g_shapes[tear_i].ring;
    g_ready = true;
}

const ShapeCache& shape_cache(int index) {
    ensure_shape_cache();
    if (index < 0 || index >= generated::kShapeCount) index = 0;
    return g_shapes[index];
}

int shape_index(std::string_view name) {
    for (int i = 0; i < generated::kShapeCount; i++) {
        if (name == generated::kShapeNames[static_cast<std::size_t>(i)]) return i;
    }
    return 0;
}

Path capsule_path(double n, double e, double R) {
    const double t = n / 2;
    const double s = R - e / 2 + t;
    const double r = R + e / 2 - t;
    char buf[256];
    std::snprintf(buf, sizeof(buf),
                  "M%.6f %.6fA%.6f %.6f 0 0 1 %.6f %.6fL%.6f %.6fA%.6f %.6f 0 0 1 %.6f %.6fZ",
                  R - t, s, t, t, R + t, s, R + t, r, t, t, R - t, r);
    return parse_svg_path(buf);
}

Path taper_path(double n, double e, double t, double R) {
    const double s = n / 2, r = e / 2, i = R - t / 2, o = R + t / 2;
    char buf[256];
    std::snprintf(buf, sizeof(buf),
                  "M%.6f %.6fA%.6f %.6f 0 0 1 %.6f %.6fL%.6f %.6fA%.6f %.6f 0 0 1 %.6f %.6fZ",
                  R - s, i + s, s, s, R + s, i + s, R + r, o - r, r, r, R - r, o - r);
    return parse_svg_path(buf);
}

std::vector<Vec2> overlay_ring(const char* kind, double R, const std::vector<Vec2>& tear_ring) {
    if (kind && std::strcmp(kind, "pencil") == 0 && !tear_ring.empty()) {
        return rotate_ring(tear_ring, static_cast<double>(tear_ring.size()) / 2.0, R);
    }
    return circle_ring(R, kRingN);
}

std::vector<double> solid_radii(const generated::SolidSample* solid, int n, double angle, int bins) {
    const double c = std::cos(angle), s = std::sin(angle);
    std::vector<std::array<double, 3>> r(static_cast<std::size_t>(n));
    for (int i = 0; i < n; i++) {
        r[static_cast<std::size_t>(i)] = {solid[i].x * c + solid[i].z * s, solid[i].y, solid[i].rad};
    }
    std::vector<double> raw(static_cast<std::size_t>(bins));
    for (int idx = 0; idx < bins; idx++) {
        const double u = (static_cast<double>(idx) / static_cast<double>(bins)) * kPi * 2;
        const double d = std::cos(u), m = std::sin(u);
        double f = 0;
        for (int i = 0; i < n; i++) {
            const double h = r[static_cast<std::size_t>(i)][0];
            const double y = r[static_cast<std::size_t>(i)][1];
            const double k = r[static_cast<std::size_t>(i)][2];
            const double v = d * h + m * y;
            const double b = v * v - (h * h + y * y) + k * k;
            if (b <= 0) continue;
            const double x = v + std::sqrt(b);
            if (x > f) f = x;
        }
        raw[static_cast<std::size_t>(idx)] = f;
    }
    const int o = bins;
    std::vector<double> out(static_cast<std::size_t>(bins));
    for (int i = 0; i < bins; i++) {
        out[static_cast<std::size_t>(i)] =
            (raw[static_cast<std::size_t>((i - 2 + o) % o)] + 4 * raw[static_cast<std::size_t>((i - 1 + o) % o)] +
             6 * raw[static_cast<std::size_t>(i)] + 4 * raw[static_cast<std::size_t>((i + 1) % o)] +
             raw[static_cast<std::size_t>((i + 2) % o)]) /
            16.0;
    }
    return out;
}

std::vector<Vec2> turn_at(int shape_i, const std::vector<Vec2>& ring, double yaw, double R) {
    const char* name = generated::kShapeNames[static_cast<std::size_t>(shape_i)];
    const generated::SolidSample* samples = nullptr;
    int n = 0;
    for (int i = 0; i < generated::kSolidCount; i++) {
        if (std::strcmp(generated::kSolids[i].name, name) == 0) {
            samples = generated::kSolids[i].samples;
            n = generated::kSolids[i].count;
            break;
        }
    }
    if (!samples) return ring;
    auto rest = solid_radii(samples, n, 0);
    auto cur = solid_radii(samples, n, yaw);
    std::vector<double> v(cur.size());
    for (std::size_t i = 0; i < cur.size(); i++) {
        v[i] = clamp((cur[i] + 12) / (rest[i] + 12), 0.32, 1.5);
    }
    const int nn = static_cast<int>(v.size());
    for (int p = 0; p < 3; p++) {
        std::vector<double> prev = v;
        for (int A = 0; A < nn; A++) {
            v[static_cast<std::size_t>(A)] =
                (prev[static_cast<std::size_t>((A - 2 + nn) % nn)] +
                 4 * prev[static_cast<std::size_t>((A - 1 + nn) % nn)] + 6 * prev[static_cast<std::size_t>(A)] +
                 4 * prev[static_cast<std::size_t>((A + 1) % nn)] +
                 prev[static_cast<std::size_t>((A + 2) % nn)]) /
                16.0;
        }
    }
    std::vector<Vec2> out(ring.size());
    for (std::size_t i = 0; i < ring.size() && i < v.size(); i++) {
        out[i] = {R + (ring[i].x - R) * v[i], R + (ring[i].y - R) * v[i]};
    }
    return out;
}

} // namespace sim
} // namespace expression
