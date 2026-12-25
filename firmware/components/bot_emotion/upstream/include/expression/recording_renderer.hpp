#pragma once

#include "expression/renderer.hpp"

#include <cstdint>
#include <string>
#include <vector>

namespace expression {

class RecordingRenderer final : public IRenderer {
public:
    void begin_frame() override;
    void end_frame() override;
    void save() override;
    void restore() override;
    void concat_transform(const Mat3& m) override;
    void push_clip(const Path& path) override;
    void pop_clip() override;
    void set_fill_color(Color c) override;
    void set_fill_linear_gradient(const LinearGradient& gradient) override;
    void clear_fill_gradient() override;
    void set_stroke_color(Color c) override;
    void set_fill_opacity(double a) override;
    void set_stroke_opacity(double a) override;
    void set_stroke_width(double w) override;
    void set_blend_mode(BlendMode mode) override;
    void fill_path(const Path& path) override;
    void stroke_path(const Path& path) override;
    void draw_circle(Vec2 center, double radius) override;
    void draw_polygon(const Vec2* pts, int count) override;

    void clear();
    const std::vector<std::string>& commands() const { return commands_; }
    std::uint64_t command_hash() const;
    int command_count() const { return static_cast<int>(commands_.size()); }
    std::string dump() const;

private:
    void emit(std::string line);
    std::vector<std::string> commands_;
};

} // namespace expression
