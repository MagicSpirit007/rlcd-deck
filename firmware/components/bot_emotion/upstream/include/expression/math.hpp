#pragma once

#include <array>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace expression {

inline constexpr double kPi = 3.14159265358979323846;
inline constexpr double kDt = 1.0 / 120.0;
inline constexpr double kMaxOuterDt = 0.1;

struct Vec2 {
    double x = 0;
    double y = 0;
};

inline Vec2 operator+(Vec2 a, Vec2 b) { return {a.x + b.x, a.y + b.y}; }
inline Vec2 operator-(Vec2 a, Vec2 b) { return {a.x - b.x, a.y - b.y}; }
inline Vec2 operator*(Vec2 a, double s) { return {a.x * s, a.y * s}; }

struct Spring {
    double x = 0;
    double v = 0;
    double t = 0;
};

struct Color {
    std::uint8_t r = 0;
    std::uint8_t g = 0;
    std::uint8_t b = 0;
    std::uint8_t a = 255;
};

enum class BlendMode : std::uint8_t {
    SrcOver = 0,
    Multiply,
    Screen,
    Add,
};

enum class PathVerb : std::uint8_t {
    Move = 0,
    Line,
    Quad,
    Cubic,
    Close,
};

struct Path {
    std::vector<PathVerb> verbs;
    std::vector<Vec2> points;

    void clear();
    void move_to(double x, double y);
    void line_to(double x, double y);
    void quad_to(double cx, double cy, double x, double y);
    void cubic_to(double c1x, double c1y, double c2x, double c2y, double x, double y);
    void close();
    bool empty() const { return verbs.empty(); }
};

struct Mat3 {
    // SVG matrix(a b c d e f): x' = a*x + c*y + e; y' = b*x + d*y + f
    double a = 1;
    double b = 0;
    double c = 0;
    double d = 1;
    double e = 0;
    double f = 0;

    static Mat3 identity();
    static Mat3 translate(double x, double y);
    static Mat3 rotate_deg(double deg);
    static Mat3 scale(double sx, double sy);
    static Mat3 from_svg(double a, double b, double c, double d, double e, double f);

    Vec2 apply(Vec2 p) const;
};

// Apply rhs first, then lhs: (lhs * rhs).apply(p) == lhs.apply(rhs.apply(p))
Mat3 operator*(const Mat3& lhs, const Mat3& rhs);

class Mulberry32 {
public:
    explicit Mulberry32(std::uint32_t seed = 1);
    void seed(std::uint32_t s);
    std::uint32_t state() const { return state_; }
    double next();
    double rand(double a, double b);
    int sign();
    void discard();

private:
    std::uint32_t state_ = 1;
};

double clamp(double n, double a, double b);
float clampf(float n, float a, float b);
double lerp(double a, double b, double t);
Vec2 lerp_vec(Vec2 a, Vec2 b, double t);

double ease_k2(double n);
double ease_rc(double n);
double ease_y1e(double n);
double ease_dke(double n);
double ease_rn(double n, double bs = 1.0 / 60.0);

Spring make_spring(double x);
void step_spring(Spring& s, double freq, double damp, double dt);
int spring_steps(double dt);

void lerp_poly(const Vec2* a, const Vec2* b, int n, double t, Vec2* out);
Vec2 centroid(const Vec2* pts, int n);

Path parse_svg_path(std::string_view d);
void flatten_path(const Path& path, std::vector<Vec2>& out, double step = 4);
std::vector<Vec2> flatten_svg(std::string_view d, double step = 4);

using SpanFn = void (*)(void* ctx, double y, double& left, double& right);

void build_span_tables(const std::vector<Vec2>& pts, double re, int bins,
                       std::vector<double>& left, std::vector<double>& right,
                       double& y0, double& y1);
void span_at_y(const std::vector<double>& left, const std::vector<double>& right,
               double y0, double y1, double y, double& lo, double& hi);
void span_poly(const Vec2* pts, int n, double y, double re, double& lo, double& hi);

void rot3(double turn, double tilt, double roll, double out[9]);
void rel_rot(const double pose[3], const double home[3], double out[9]);

std::vector<Vec2> circle_ring(double r, int n = 96);
std::vector<Vec2> polar_ring(const std::vector<Vec2>& pts, double r, int n = 96);
std::vector<Vec2> rotate_ring(const std::vector<Vec2>& pts, double shift, double r);
std::vector<Vec2> lerp_ring(const std::vector<Vec2>& a, const std::vector<Vec2>& b, double t);
Path closed_spline(const std::vector<Vec2>& pts);
Path poly_path(const Vec2* pts, int n);

Color color_hex(std::string_view hex, std::uint8_t alpha = 255);
Color color_rgb(std::uint8_t r, std::uint8_t g, std::uint8_t b, std::uint8_t a = 255);
Color color_hsl(double h, double s, double l, double alpha = 1);

std::uint64_t fnv1a64(std::string_view s);
std::uint64_t fnv1a64_add(std::uint64_t h, std::string_view s);

} // namespace expression
