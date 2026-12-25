#pragma once

#include "expression/math.hpp"

namespace expression {

struct GradientStop {
    double offset = 0;
    Color color{};
};

struct LinearGradient {
    Vec2 start{};
    Vec2 end{};
    std::array<GradientStop, 5> stops{};
    int stop_count = 0;
};

class IRenderer {
public:
    virtual ~IRenderer() = default;

    virtual void begin_frame() = 0;
    virtual void end_frame() = 0;

    virtual void save() = 0;
    virtual void restore() = 0;
    virtual void concat_transform(const Mat3& m) = 0;

    virtual void push_clip(const Path& path) = 0;
    virtual void pop_clip() = 0;

    virtual void set_fill_color(Color c) = 0;
    virtual void set_fill_linear_gradient(const LinearGradient& gradient) = 0;
    virtual void clear_fill_gradient() = 0;
    virtual void set_stroke_color(Color c) = 0;
    virtual void set_fill_opacity(double a) = 0;
    virtual void set_stroke_opacity(double a) = 0;
    virtual void set_stroke_width(double w) = 0;
    virtual void set_blend_mode(BlendMode mode) = 0;

    virtual void fill_path(const Path& path) = 0;
    virtual void stroke_path(const Path& path) = 0;
    virtual void draw_circle(Vec2 center, double radius) = 0;
    virtual void draw_polygon(const Vec2* pts, int count) = 0;
};

} // namespace expression
