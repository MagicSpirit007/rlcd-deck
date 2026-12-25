#include "expression/recording_renderer.hpp"

#include <algorithm>
#include <cstdio>
#include <sstream>

namespace expression {

namespace {

std::string fmt_d(double v) {
    char buf[64];
    std::snprintf(buf, sizeof(buf), "%.6f", v);
    return buf;
}

std::string fmt_color(Color c) {
    char buf[32];
    std::snprintf(buf, sizeof(buf), "#%02x%02x%02x%02x", c.r, c.g, c.b, c.a);
    return buf;
}

std::string fmt_mat(const Mat3& m) {
    return fmt_d(m.a) + "," + fmt_d(m.b) + "," + fmt_d(m.c) + "," + fmt_d(m.d) + "," + fmt_d(m.e) +
           "," + fmt_d(m.f);
}

std::string fmt_path(const Path& p) {
    std::string s;
    std::size_t pi = 0;
    for (PathVerb v : p.verbs) {
        if (!s.empty()) s += " ";
        if (v == PathVerb::Move) {
            s += "M" + fmt_d(p.points[pi].x) + "," + fmt_d(p.points[pi].y);
            pi++;
        } else if (v == PathVerb::Line) {
            s += "L" + fmt_d(p.points[pi].x) + "," + fmt_d(p.points[pi].y);
            pi++;
        } else if (v == PathVerb::Quad) {
            s += "Q" + fmt_d(p.points[pi].x) + "," + fmt_d(p.points[pi].y) + "," +
                 fmt_d(p.points[pi + 1].x) + "," + fmt_d(p.points[pi + 1].y);
            pi += 2;
        } else if (v == PathVerb::Cubic) {
            s += "C" + fmt_d(p.points[pi].x) + "," + fmt_d(p.points[pi].y) + "," +
                 fmt_d(p.points[pi + 1].x) + "," + fmt_d(p.points[pi + 1].y) + "," +
                 fmt_d(p.points[pi + 2].x) + "," + fmt_d(p.points[pi + 2].y);
            pi += 3;
        } else {
            s += "Z";
        }
    }
    return s;
}

const char* blend_name(BlendMode m) {
    switch (m) {
    case BlendMode::Multiply:
        return "multiply";
    case BlendMode::Screen:
        return "screen";
    case BlendMode::Add:
        return "add";
    case BlendMode::SrcOver:
    default:
        return "srcOver";
    }
}

} // namespace

void RecordingRenderer::emit(std::string line) { commands_.push_back(std::move(line)); }

void RecordingRenderer::clear() { commands_.clear(); }

void RecordingRenderer::begin_frame() { emit("begin"); }
void RecordingRenderer::end_frame() { emit("end"); }
void RecordingRenderer::save() { emit("save"); }
void RecordingRenderer::restore() { emit("restore"); }

void RecordingRenderer::concat_transform(const Mat3& m) { emit("concat " + fmt_mat(m)); }

void RecordingRenderer::push_clip(const Path& path) { emit("push_clip " + fmt_path(path)); }
void RecordingRenderer::pop_clip() { emit("pop_clip"); }

void RecordingRenderer::set_fill_color(Color c) { emit("fill_color " + fmt_color(c)); }
void RecordingRenderer::set_fill_linear_gradient(const LinearGradient& gradient) {
    std::string line = "fill_linear " + fmt_d(gradient.start.x) + "," + fmt_d(gradient.start.y) +
                       " " + fmt_d(gradient.end.x) + "," + fmt_d(gradient.end.y);
    const int count = std::max(0, std::min(gradient.stop_count, 5));
    for (int i = 0; i < count; ++i) {
        line += " " + fmt_d(gradient.stops[static_cast<std::size_t>(i)].offset) + ":" +
                fmt_color(gradient.stops[static_cast<std::size_t>(i)].color);
    }
    emit(std::move(line));
}
void RecordingRenderer::clear_fill_gradient() { emit("fill_linear none"); }
void RecordingRenderer::set_stroke_color(Color c) { emit("stroke_color " + fmt_color(c)); }
void RecordingRenderer::set_fill_opacity(double a) { emit("fill_opacity " + fmt_d(a)); }
void RecordingRenderer::set_stroke_opacity(double a) { emit("stroke_opacity " + fmt_d(a)); }
void RecordingRenderer::set_stroke_width(double w) { emit("stroke_width " + fmt_d(w)); }
void RecordingRenderer::set_blend_mode(BlendMode mode) {
    emit(std::string("blend ") + blend_name(mode));
}

void RecordingRenderer::fill_path(const Path& path) { emit("fill_path " + fmt_path(path)); }
void RecordingRenderer::stroke_path(const Path& path) { emit("stroke_path " + fmt_path(path)); }

void RecordingRenderer::draw_circle(Vec2 center, double radius) {
    emit("circle " + fmt_d(center.x) + "," + fmt_d(center.y) + " r=" + fmt_d(radius));
}

void RecordingRenderer::draw_polygon(const Vec2* pts, int count) {
    std::string s = "polygon";
    for (int i = 0; i < count; i++) s += " " + fmt_d(pts[i].x) + "," + fmt_d(pts[i].y);
    emit(std::move(s));
}

std::uint64_t RecordingRenderer::command_hash() const {
    std::uint64_t h = 14695981039346656037ull;
    for (const auto& c : commands_) {
        h = fnv1a64_add(h, c);
        h = fnv1a64_add(h, "\n");
    }
    return h;
}

std::string RecordingRenderer::dump() const {
    std::ostringstream os;
    for (const auto& c : commands_) os << c << '\n';
    return os.str();
}

} // namespace expression
