#include "bot_emotion.h"
#include "st7305_panel.h"

#include "expression/engine.hpp"
#include "expression/renderer.hpp"
#include "expression/types.hpp"

#include <algorithm>
#include <array>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <new>
#include <string_view>

#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/task.h"
#include "src/libs/thorvg/thorvg_capi.h"

namespace {

constexpr const char *kTag = "bot_emotion";
constexpr int kVpX = BOT_EMOTION_VP_X;
constexpr int kVpY = BOT_EMOTION_VP_Y;
constexpr int kVpW = BOT_EMOTION_VP_W;
constexpr int kVpH = BOT_EMOTION_VP_H;
constexpr int kStyleDepth = 16;
constexpr int kBoundsPad = 4;
constexpr size_t kBatchCmdCap = 128;
constexpr size_t kBatchPtCap = 384;
// Static heap-backed scratch for append_path_fast (called exclusively under s_ui_lock)
std::array<Tvg_Path_Command, kBatchCmdCap> *s_path_cmds = nullptr;
std::array<Tvg_Point, kBatchPtCap> *s_path_pts = nullptr;
constexpr double kViewMin = -15.0;
constexpr double kViewSize = 259.0;
constexpr double kCharScale = 0.82;

struct PixelBounds {
    int x1 = kVpW;
    int y1 = kVpH;
    int x2 = -1;
    int y2 = -1;

    bool valid() const { return x1 <= x2 && y1 <= y2; }
    void reset() {
        x1 = kVpW;
        y1 = kVpH;
        x2 = -1;
        y2 = -1;
    }
    void include(const PixelBounds &o) {
        if (!o.valid()) return;
        if (!valid()) {
            *this = o;
            return;
        }
        x1 = std::min(x1, o.x1);
        y1 = std::min(y1, o.y1);
        x2 = std::max(x2, o.x2);
        y2 = std::max(y2, o.y2);
    }
    void clamp() {
        if (!valid()) return;
        x1 = std::clamp(x1, 0, kVpW - 1);
        y1 = std::clamp(y1, 0, kVpH - 1);
        x2 = std::clamp(x2, 0, kVpW - 1);
        y2 = std::clamp(y2, 0, kVpH - 1);
        if (x1 > x2 || y1 > y2) reset();
    }
};

PixelBounds full_vp_bounds() { return {0, 0, kVpW - 1, kVpH - 1}; }

PixelBounds intersect_bounds(PixelBounds a, const PixelBounds &b) {
    if (!a.valid() || !b.valid()) return {};
    a.x1 = std::max(a.x1, b.x1);
    a.y1 = std::max(a.y1, b.y1);
    a.x2 = std::min(a.x2, b.x2);
    a.y2 = std::min(a.y2, b.y2);
    if (!a.valid()) a.reset();
    return a;
}

Tvg_Matrix to_tvg_matrix(const expression::Mat3 &m) {
    return {
        static_cast<float>(m.a), static_cast<float>(m.c), static_cast<float>(m.e),
        static_cast<float>(m.b), static_cast<float>(m.d), static_cast<float>(m.f),
        0.0f, 0.0f, 1.0f,
    };
}

expression::Mat3 rlcd_viewport_matrix() {
    const double draw = kVpH * kCharScale;
    const double scale = draw / kViewSize;
    const double off_x = (kVpW - draw) * 0.5;
    const double off_y = (kVpH - draw) * 0.5 + 1.0;
    return expression::Mat3::from_svg(
        scale, 0.0, 0.0, scale,
        off_x - kViewMin * scale,
        off_y - kViewMin * scale);
}

bool xform_pt(const expression::Mat3 &m, expression::Vec2 p, double &ox, double &oy) {
    ox = m.a * p.x + m.c * p.y + m.e;
    oy = m.b * p.x + m.d * p.y + m.f;
    return std::isfinite(ox) && std::isfinite(oy);
}

PixelBounds compute_path_bounds(const expression::Path &in,
                                const expression::Mat3 &m,
                                double stroke_w) {
    if (in.points.empty()) return {};
    double min_x = 1e9, min_y = 1e9, max_x = -1e9, max_y = -1e9;
    for (const expression::Vec2 pt : in.points) {
        double x = 0.0, y = 0.0;
        if (!xform_pt(m, pt, x, y)) return full_vp_bounds();
        min_x = std::min(min_x, x);
        min_y = std::min(min_y, y);
        max_x = std::max(max_x, x);
        max_y = std::max(max_y, y);
    }
    const double sx = std::hypot(m.a, m.b);
    const double sy = std::hypot(m.c, m.d);
    const double pad = kBoundsPad + std::max(0.0, stroke_w) * std::max(sx, sy) * 0.6;
    PixelBounds b{
        static_cast<int>(std::floor(min_x - pad)),
        static_cast<int>(std::floor(min_y - pad)),
        static_cast<int>(std::ceil(max_x + pad)),
        static_cast<int>(std::ceil(max_y + pad)),
    };
    b.clamp();
    return b;
}

PixelBounds compute_circle_bounds(expression::Vec2 c, double r,
                                  const expression::Mat3 &m, double extra_px) {
    double x = 0.0, y = 0.0;
    if (!xform_pt(m, c, x, y)) return full_vp_bounds();
    const double ex = r * std::hypot(m.a, m.c) + kBoundsPad + extra_px;
    const double ey = r * std::hypot(m.b, m.d) + kBoundsPad + extra_px;
    if (!std::isfinite(ex) || !std::isfinite(ey)) return full_vp_bounds();
    PixelBounds b{
        static_cast<int>(std::floor(x - ex)),
        static_cast<int>(std::floor(y - ey)),
        static_cast<int>(std::ceil(x + ex)),
        static_cast<int>(std::ceil(y + ey)),
    };
    b.clamp();
    return b;
}

bool append_path_scalar(Tvg_Paint *out, const expression::Path &in) {
    if (!out) return false;
    size_t pt = 0;
    expression::Vec2 cur{};
    for (expression::PathVerb v : in.verbs) {
        Tvg_Result r = TVG_RESULT_SUCCESS;
        switch (v) {
            case expression::PathVerb::Move:
                if (pt < in.points.size()) {
                    cur = in.points[pt++];
                    r = tvg_shape_move_to(out, static_cast<float>(cur.x), static_cast<float>(cur.y));
                }
                break;
            case expression::PathVerb::Line:
                if (pt < in.points.size()) {
                    cur = in.points[pt++];
                    r = tvg_shape_line_to(out, static_cast<float>(cur.x), static_cast<float>(cur.y));
                }
                break;
            case expression::PathVerb::Quad:
                if (pt + 1 < in.points.size()) {
                    const auto ctrl = in.points[pt];
                    const auto end = in.points[pt + 1];
                    const expression::Vec2 c1{(cur.x + 2.0 * ctrl.x) / 3.0, (cur.y + 2.0 * ctrl.y) / 3.0};
                    const expression::Vec2 c2{(end.x + 2.0 * ctrl.x) / 3.0, (end.y + 2.0 * ctrl.y) / 3.0};
                    r = tvg_shape_cubic_to(out,
                                           static_cast<float>(c1.x), static_cast<float>(c1.y),
                                           static_cast<float>(c2.x), static_cast<float>(c2.y),
                                           static_cast<float>(end.x), static_cast<float>(end.y));
                    cur = end;
                    pt += 2;
                }
                break;
            case expression::PathVerb::Cubic:
                if (pt + 2 < in.points.size()) {
                    const auto c1 = in.points[pt];
                    const auto c2 = in.points[pt + 1];
                    const auto end = in.points[pt + 2];
                    r = tvg_shape_cubic_to(out,
                                           static_cast<float>(c1.x), static_cast<float>(c1.y),
                                           static_cast<float>(c2.x), static_cast<float>(c2.y),
                                           static_cast<float>(end.x), static_cast<float>(end.y));
                    cur = end;
                    pt += 3;
                }
                break;
            case expression::PathVerb::Close:
                r = tvg_shape_close(out);
                break;
        }
        if (r != TVG_RESULT_SUCCESS) return false;
    }
    return true;
}

bool append_path_fast(Tvg_Paint *out, const expression::Path &in) {
    if (!out || in.verbs.empty() || in.points.empty()) return false;
    if (in.verbs.size() > kBatchCmdCap) return append_path_scalar(out, in);
    if (!s_path_cmds) s_path_cmds = new (std::nothrow) std::array<Tvg_Path_Command, kBatchCmdCap>();
    if (!s_path_pts) s_path_pts = new (std::nothrow) std::array<Tvg_Point, kBatchPtCap>();
    if (!s_path_cmds || !s_path_pts) return append_path_scalar(out, in);

    auto &cmds = *s_path_cmds;
    auto &pts = *s_path_pts;
    size_t ip = 0, cc = 0, pc = 0;
    expression::Vec2 cur{};
    auto push_pt = [&](expression::Vec2 p) -> bool {
        if (pc >= pts.size()) return false;
        pts[pc++] = {static_cast<float>(p.x), static_cast<float>(p.y)};
        return true;
    };

    for (expression::PathVerb v : in.verbs) {
        Tvg_Path_Command cmd = TVG_PATH_COMMAND_CLOSE;
        switch (v) {
            case expression::PathVerb::Move:
                if (ip >= in.points.size()) return false;
                cur = in.points[ip++];
                cmd = TVG_PATH_COMMAND_MOVE_TO;
                if (!push_pt(cur)) return append_path_scalar(out, in);
                break;
            case expression::PathVerb::Line:
                if (ip >= in.points.size()) return false;
                cur = in.points[ip++];
                cmd = TVG_PATH_COMMAND_LINE_TO;
                if (!push_pt(cur)) return append_path_scalar(out, in);
                break;
            case expression::PathVerb::Quad: {
                if (ip + 1 >= in.points.size()) return false;
                const auto ctrl = in.points[ip];
                const auto end = in.points[ip + 1];
                const expression::Vec2 c1{(cur.x + 2.0 * ctrl.x) / 3.0, (cur.y + 2.0 * ctrl.y) / 3.0};
                const expression::Vec2 c2{(end.x + 2.0 * ctrl.x) / 3.0, (end.y + 2.0 * ctrl.y) / 3.0};
                cmd = TVG_PATH_COMMAND_CUBIC_TO;
                if (!push_pt(c1) || !push_pt(c2) || !push_pt(end)) {
                    return append_path_scalar(out, in);
                }
                cur = end;
                ip += 2;
                break;
            }
            case expression::PathVerb::Cubic:
                if (ip + 2 >= in.points.size()) return false;
                cmd = TVG_PATH_COMMAND_CUBIC_TO;
                if (!push_pt(in.points[ip]) || !push_pt(in.points[ip + 1]) || !push_pt(in.points[ip + 2])) {
                    return append_path_scalar(out, in);
                }
                cur = in.points[ip + 2];
                ip += 3;
                break;
            case expression::PathVerb::Close:
                cmd = TVG_PATH_COMMAND_CLOSE;
                break;
        }
        cmds[cc++] = cmd;
    }
    return tvg_shape_append_path(out, cmds.data(), static_cast<uint32_t>(cc),
                                 pts.data(), static_cast<uint32_t>(pc)) == TVG_RESULT_SUCCESS;
}

inline uint8_t is_white_argb(uint32_t c) {
    const uint32_t r = (c >> 16) & 0xFFu;
    const uint32_t g = (c >> 8) & 0xFFu;
    const uint32_t b = c & 0xFFu;
    return static_cast<uint8_t>((r + (g << 1) + b) >= 512u);
}

/**
 * Packs ONLY the dirty sub-rectangle [dx1..dx2] x [dy1..dy2] (in viewport coordinates)
 * into the 15,000-byte landscape ST7305 framebuffer.
 * Because kVpX=40 (even) and kVpY=28..223 (exact 4-row column boundaries b=19..67),
 * this NEVER touches the top header (y=0..27) or bottom 2-line CJK subtitles (y=224..299).
 */
bool pack_dirty_vp_to_st7305(const uint32_t *argb,
                             const PixelBounds &dirty,
                             uint8_t *fb15000) {
    if (!dirty.valid() || !argb || !fb15000) return false;
    bool changed = false;

    const int sx_min = (kVpX + dirty.x1) & ~1;
    const int sx_max = std::min(kVpX + kVpW - 2, (kVpX + dirty.x2) & ~1);
    const int sy_min = kVpY + dirty.y1;
    const int sy_max = kVpY + dirty.y2;

    // ST7305 byte column b covers screen y in [299 - (b*4+3) .. 299 - b*4]
    const int b_min = std::max(19, (299 - sy_max) >> 2);
    const int b_max = std::min(67, (299 - sy_min) >> 2);

    for (int b = b_min; b <= b_max; ++b) {
        const int y0 = (299 - (b * 4 + 0)) - kVpY;
        const int y1 = y0 - 1;
        const int y2 = y0 - 2;
        const int y3 = y0 - 3;
        const uint32_t *r0 = argb + static_cast<size_t>(y0) * kVpW;
        const uint32_t *r1 = argb + static_cast<size_t>(y1) * kVpW;
        const uint32_t *r2 = argb + static_cast<size_t>(y2) * kVpW;
        const uint32_t *r3 = argb + static_cast<size_t>(y3) * kVpW;

        uint8_t *dst = fb15000 + static_cast<size_t>(sx_min >> 1) * 75u + static_cast<size_t>(b);
        for (int sx = sx_min; sx <= sx_max; sx += 2) {
            const int vx = sx - kVpX;
            const uint8_t byte = static_cast<uint8_t>(
                (is_white_argb(r0[vx])     << 7) |
                (is_white_argb(r0[vx + 1]) << 6) |
                (is_white_argb(r1[vx])     << 5) |
                (is_white_argb(r1[vx + 1]) << 4) |
                (is_white_argb(r2[vx])     << 3) |
                (is_white_argb(r2[vx + 1]) << 2) |
                (is_white_argb(r3[vx])     << 1) |
                (is_white_argb(r3[vx + 1]) << 0));
            if (*dst != byte) {
                *dst = byte;
                changed = true;
            }
            dst += 75;
        }
    }
    return changed;
}

void clear_vp_rect_white(uint32_t *argb, const PixelBounds &b) {
    if (!argb || !b.valid()) return;
    const size_t row_bytes = static_cast<size_t>(b.x2 - b.x1 + 1) * sizeof(uint32_t);
    for (int y = b.y1; y <= b.y2; ++y) {
        std::memset(argb + static_cast<size_t>(y) * kVpW + b.x1, 0xFF, row_bytes);
    }
}

enum class VoiceVisualPhase : uint8_t {
    Idle = 0,
    Waking,
    Listening,
    Capturing,
    Thinking,
    Tool,
    Speaking,
    Cooldown,
    Muted,
    Error,
};

/**
 * High-contrast 1-bit monochrome ThorVG renderer for BotEmotionLVGL on 400x300 RLCD.
 *  - White paper background (maximizes reflective readability)
 *  - Black silhouette (`kFg`) + pure white eyes (`kEyeBg` inside clip)
 *  - Chromatic accents (hearts, sparkles, confetti, spin trails, badge, blush, ripples)
 *    receive dual-contrast ink (white + black outline/halo) so they pop clearly both
 *    OVER the black body AND outside on white paper!
 */
class RlcdMonoRenderer final : public expression::IRenderer {
public:
    struct Style {
        expression::Mat3 transform = expression::Mat3::identity();
        expression::Color fill{0, 0, 0, 255};
        expression::LinearGradient gradient{};
        bool gradient_enabled = false;
        expression::Color stroke{0, 0, 0, 255};
        double fill_opacity = 1.0;
        double stroke_opacity = 1.0;
        double stroke_width = 1.0;
        expression::BlendMode blend = expression::BlendMode::SrcOver;
        bool clip_active = false;
    };

    RlcdMonoRenderer(uint32_t *argb_buf, Tvg_Canvas *canvas)
        : argb_(argb_buf), canvas_(canvas) {}

    void invalidate_full() {
        first_frame_ = true;
        prev_bounds_.reset();
    }

    const PixelBounds &last_dirty() const { return last_dirty_; }
    const PixelBounds &frame_bounds() const { return frame_bounds_; }

    void set_voice_hud(bool muted,
                       uint8_t mic_level,
                       uint8_t spk_level,
                       VoiceVisualPhase phase,
                       double clock_sec,
                       bool animate_speaking_face = false) {
        hud_muted_ = muted;
        hud_mic_level_ = mic_level;
        hud_spk_level_ = spk_level;
        hud_phase_ = phase;
        hud_clock_sec_ = clock_sec;
        hud_animate_face_ = animate_speaking_face;
        if (phase == VoiceVisualPhase::Speaking && animate_speaking_face && !muted) {
            const float target = std::clamp(static_cast<float>(spk_level) / 100.0f, 0.0f, 1.0f);
            const float alpha = (target > hud_spk_env_) ? 0.45f : 0.18f;
            hud_spk_env_ += (target - hud_spk_env_) * alpha;
        } else {
            hud_spk_env_ = 0.0f;
        }
    }

    void begin_frame() override {
        if (frame_scene_) {
            tvg_paint_del(frame_scene_);
            frame_scene_ = nullptr;
        }
        frame_scene_ = tvg_scene_new();
        clip_scene_ = nullptr;
        clip_active_ = false;
        stack_size_ = 0;

        PixelBounds to_clear = first_frame_ ? full_vp_bounds() : prev_bounds_;
        clear_vp_rect_white(argb_, to_clear);

        frame_bounds_.reset();
        clip_bounds_.reset();
        style_ = Style{};
        style_.transform = rlcd_viewport_matrix();
        if (hud_phase_ == VoiceVisualPhase::Speaking && hud_animate_face_ &&
            !hud_muted_ && hud_spk_env_ > 0.04f) {
            // Subtle speech-energy rhythm (bounded <= 4 px bob, <= 3.2% squash) so the face visibly
            // animates with spoken syllables while staying safely inside the 320x196 viewport.
            const double env = static_cast<double>(hud_spk_env_);
            const double wave = std::sin(hud_clock_sec_ * 14.0);
            const double sx = 1.0 + env * 0.032 * wave;
            const double sy = 1.0 - env * 0.028 * wave;
            const double bob_y = -env * (1.5 + 2.2 * (0.5 + 0.5 * wave));
            const double cx = kVpW * 0.5;
            const double cy = kVpH * 0.5;
            style_.transform =
                expression::Mat3::translate(cx, cy + bob_y) *
                expression::Mat3::scale(sx, sy) *
                expression::Mat3::translate(-cx, -cy) *
                style_.transform;
        }
    }

    void end_frame() override {
        if (clip_active_) pop_clip();

        PixelBounds raster_bounds = first_frame_ ? full_vp_bounds() : frame_bounds_;
        raster_bounds.clamp();

        if (frame_scene_ && raster_bounds.valid()) {
            const Tvg_Result vr = tvg_canvas_set_viewport(
                canvas_,
                raster_bounds.x1,
                raster_bounds.y1,
                raster_bounds.x2 - raster_bounds.x1 + 1,
                raster_bounds.y2 - raster_bounds.y1 + 1);
            if (vr == TVG_RESULT_SUCCESS &&
                tvg_canvas_push(canvas_, frame_scene_) == TVG_RESULT_SUCCESS) {
                frame_scene_ = nullptr;
                if (tvg_canvas_draw(canvas_) == TVG_RESULT_SUCCESS) {
                    tvg_canvas_sync(canvas_);
                }
                tvg_canvas_clear(canvas_, true);
            } else {
                tvg_paint_del(frame_scene_);
                frame_scene_ = nullptr;
            }
        } else if (frame_scene_) {
            tvg_paint_del(frame_scene_);
            frame_scene_ = nullptr;
        }

        // Fast direct-pixel monochrome phase HUD (< 0.05 ms) AFTER ThorVG finishes so side bars
        // NEVER inflate ThorVG's software rasterization bounding box!
        // Note: Thinking already renders 3 center bouncing dots via BotEmotionLVGL, so do NOT
        // draw duplicate top-right thinking dots.
        PixelBounds hud_bounds{};
        if (hud_muted_ || hud_phase_ == VoiceVisualPhase::Muted) {
            draw_muted_badge_fast(hud_bounds);
        } else if (hud_phase_ == VoiceVisualPhase::Speaking) {
            draw_speaking_waves_fast(hud_spk_level_, hud_clock_sec_, hud_bounds);
        } else if (hud_phase_ == VoiceVisualPhase::Capturing) {
            draw_side_mic_bars_fast(std::max<uint8_t>(hud_mic_level_, 28u), true, hud_clock_sec_, hud_bounds);
        } else if (hud_phase_ == VoiceVisualPhase::Listening && hud_mic_level_ > 5) {
            draw_side_mic_bars_fast(hud_mic_level_, false, hud_clock_sec_, hud_bounds);
        }

        frame_bounds_.include(hud_bounds);
        frame_bounds_.clamp();

        last_dirty_ = first_frame_ ? full_vp_bounds() : prev_bounds_;
        last_dirty_.include(frame_bounds_);
        last_dirty_.clamp();
        prev_bounds_ = frame_bounds_;
        first_frame_ = false;
    }

    void save() override {
        if (stack_size_ >= kStyleDepth) return;
        style_.clip_active = clip_active_;
        stack_[stack_size_++] = style_;
    }

    void restore() override {
        if (stack_size_ <= 0) return;
        const Style restored = stack_[--stack_size_];
        if (clip_active_ && !restored.clip_active) pop_clip();
        style_ = restored;
    }

    void concat_transform(const expression::Mat3 &m) override {
        style_.transform = style_.transform * m;
    }

    void push_clip(const expression::Path &path) override {
        if (!frame_scene_ || clip_active_ || path.empty()) return;
        clip_bounds_ = compute_path_bounds(path, style_.transform, 0.0);
        Tvg_Paint *scene = tvg_scene_new();
        Tvg_Paint *clipper = tvg_shape_new();
        if (!scene || !clipper || !append_path_fast(clipper, path)) {
            if (scene) tvg_paint_del(scene);
            if (clipper) tvg_paint_del(clipper);
            return;
        }
        const Tvg_Matrix m = to_tvg_matrix(style_.transform);
        const bool ok =
            tvg_paint_set_transform(clipper, &m) == TVG_RESULT_SUCCESS &&
            tvg_shape_set_fill_color(clipper, 255, 255, 255, 255) == TVG_RESULT_SUCCESS &&
            tvg_shape_set_stroke_width(clipper, 0.0f) == TVG_RESULT_SUCCESS &&
            tvg_paint_set_clip(scene, clipper) == TVG_RESULT_SUCCESS &&
            tvg_scene_push(frame_scene_, scene) == TVG_RESULT_SUCCESS;
        if (!ok) {
            tvg_paint_del(scene);
            return;
        }
        clip_scene_ = scene;
        clip_active_ = true;
        style_.clip_active = true;
    }

    void pop_clip() override {
        if (!clip_active_) return;
        clip_active_ = false;
        style_.clip_active = false;
        clip_scene_ = nullptr;
    }

    void set_fill_color(expression::Color c) override {
        style_.fill = c;
        style_.gradient_enabled = false;
    }
    void set_fill_linear_gradient(const expression::LinearGradient &g) override {
        style_.gradient = g;
        style_.gradient_enabled = g.stop_count > 0;
    }
    void clear_fill_gradient() override { style_.gradient_enabled = false; }
    void set_stroke_color(expression::Color c) override { style_.stroke = c; }
    void set_fill_opacity(double a) override { style_.fill_opacity = a; }
    void set_stroke_opacity(double a) override { style_.stroke_opacity = a; }
    void set_stroke_width(double w) override { style_.stroke_width = w; }
    void set_blend_mode(expression::BlendMode m) override { style_.blend = m; }

    void fill_path(const expression::Path &path) override {
        if (path.empty() || !frame_scene_) return;
        const double eff_a = std::clamp(style_.fill_opacity, 0.0, 1.0) * (style_.fill.a / 255.0);
        if (!style_.gradient_enabled && eff_a < 0.04) return;
        if (style_.gradient_enabled && style_.fill_opacity < 0.04) return;

        const bool chromatic = is_chromatic_fill();
        if (chromatic && style_.gradient_enabled) {
            // Fast single-pass solid ink for multi-segment SpinTrail/SpinCut ribbons (avoids 2x ThorVG spike!)
            const PixelBounds b = compute_path_bounds(path, style_.transform, 2.0);
            Tvg_Paint *ribbon = tvg_shape_new();
            if (!ribbon) return;
            const Tvg_Matrix m = to_tvg_matrix(style_.transform);
            const bool ok =
                append_path_fast(ribbon, path) &&
                tvg_paint_set_transform(ribbon, &m) == TVG_RESULT_SUCCESS &&
                tvg_shape_set_fill_color(ribbon, 0, 0, 0, 255) == TVG_RESULT_SUCCESS &&
                tvg_shape_set_stroke_color(ribbon, 255, 255, 255, 255) == TVG_RESULT_SUCCESS &&
                tvg_shape_set_stroke_width(ribbon, 1.4f) == TVG_RESULT_SUCCESS &&
                push_paint(ribbon, b);
            if (!ok) tvg_paint_del(ribbon);
            return;
        }
        if (chromatic) {
            // Fast stroke-free dual-contrast halo: expand filled path slightly around its local
            // center in pure black, then draw pure white fill on top (zero cubic-bezier stroke
            // tessellation AND 100% solid white interior over black face for stars/sparkles/hearts!).
            double lmin_x = 1e9, lmin_y = 1e9, lmax_x = -1e9, lmax_y = -1e9;
            for (const expression::Vec2 pt : path.points) {
                lmin_x = std::min(lmin_x, pt.x);
                lmin_y = std::min(lmin_y, pt.y);
                lmax_x = std::max(lmax_x, pt.x);
                lmax_y = std::max(lmax_y, pt.y);
            }
            const double cx = (lmin_x + lmax_x) * 0.5;
            const double cy = (lmin_y + lmax_y) * 0.5;
            const double half_r = std::max((lmax_x - lmin_x) * 0.5, (lmax_y - lmin_y) * 0.5);
            const double r_px = std::max(0.5, half_r * current_scale());
            const double k = 1.0 + std::clamp(2.2 / r_px, 0.14, 0.55);
            const expression::Mat3 m_halo =
                style_.transform *
                expression::Mat3::translate(cx, cy) *
                expression::Mat3::scale(k, k) *
                expression::Mat3::translate(-cx, -cy);
            const PixelBounds b_halo = compute_path_bounds(path, m_halo, 0.0);

            Tvg_Paint *halo = tvg_shape_new();
            if (halo) {
                const Tvg_Matrix tm_halo = to_tvg_matrix(m_halo);
                const bool ok =
                    append_path_fast(halo, path) &&
                    tvg_paint_set_transform(halo, &tm_halo) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_fill_color(halo, 0, 0, 0, 255) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_stroke_width(halo, 0.0f) == TVG_RESULT_SUCCESS &&
                    push_paint(halo, b_halo);
                if (!ok) tvg_paint_del(halo);
            }
            Tvg_Paint *fill = tvg_shape_new();
            if (fill) {
                const Tvg_Matrix tm_fill = to_tvg_matrix(style_.transform);
                const bool ok =
                    append_path_fast(fill, path) &&
                    tvg_paint_set_transform(fill, &tm_fill) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_fill_color(fill, 255, 255, 255, 255) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_stroke_width(fill, 0.0f) == TVG_RESULT_SUCCESS &&
                    push_paint(fill, b_halo);
                if (!ok) tvg_paint_del(fill);
            }
            return;
        }
        const PixelBounds b = compute_path_bounds(path, style_.transform, 0.0);
        Tvg_Paint *shape = tvg_shape_new();
        if (!shape) return;
        if (!append_path_fast(shape, path) || !apply_fill_style(shape, false) || !push_paint(shape, b)) {
            tvg_paint_del(shape);
        }
    }

    void stroke_path(const expression::Path &path) override {
        if (path.empty() || !frame_scene_) return;
        const double eff_a = std::clamp(style_.stroke_opacity, 0.0, 1.0) * (style_.stroke.a / 255.0);
        if (eff_a < 0.05) return;

        const bool is_blush = is_blush_color(style_.stroke);
        const bool needs_halo = is_chromatic_color(style_.stroke) || is_light_neutral(style_.stroke);
        const double inv_s = 1.0 / std::max(0.25, current_scale());
        const double core_w = std::max(style_.stroke_width, 2.0 * inv_s);
        const double halo_w = core_w + 2.6 * inv_s;
        const PixelBounds b = compute_path_bounds(path, style_.transform, needs_halo ? halo_w : core_w);
        const Tvg_Matrix m = to_tvg_matrix(style_.transform);

        if (needs_halo) {
            // Draw contrasting under-halo first so strokes are razor-sharp across both black body & white paper
            Tvg_Paint *halo = tvg_shape_new();
            if (halo) {
                const uint8_t hr = is_blush ? 0 : 255;
                const bool ok =
                    append_path_fast(halo, path) &&
                    tvg_paint_set_transform(halo, &m) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_fill_color(halo, 0, 0, 0, 0) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_stroke_color(halo, hr, hr, hr, 255) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_stroke_width(halo, static_cast<float>(halo_w)) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_stroke_cap(halo, TVG_STROKE_CAP_ROUND) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_stroke_join(halo, TVG_STROKE_JOIN_ROUND) == TVG_RESULT_SUCCESS &&
                    push_paint(halo, b);
                if (!ok) tvg_paint_del(halo);
            }
        }

        Tvg_Paint *core = tvg_shape_new();
        if (!core) return;
        const uint8_t cr = is_blush ? 255 : 0;
        const bool ok =
            append_path_fast(core, path) &&
            tvg_paint_set_transform(core, &m) == TVG_RESULT_SUCCESS &&
            tvg_shape_set_fill_color(core, 0, 0, 0, 0) == TVG_RESULT_SUCCESS &&
            tvg_shape_set_stroke_color(core, cr, cr, cr, 255) == TVG_RESULT_SUCCESS &&
            tvg_shape_set_stroke_width(core, static_cast<float>(core_w)) == TVG_RESULT_SUCCESS &&
            tvg_shape_set_stroke_cap(core, TVG_STROKE_CAP_ROUND) == TVG_RESULT_SUCCESS &&
            tvg_shape_set_stroke_join(core, TVG_STROKE_JOIN_ROUND) == TVG_RESULT_SUCCESS &&
            push_paint(core, b);
        if (!ok) tvg_paint_del(core);
    }

    void draw_circle(expression::Vec2 center, double radius) override {
        if (radius <= 0.0 || !frame_scene_) return;
        const double eff_a = std::clamp(style_.fill_opacity, 0.0, 1.0) * (style_.fill.a / 255.0);
        if (!style_.gradient_enabled && eff_a < 0.04) return;

        const bool chromatic = is_chromatic_fill();
        const PixelBounds b = compute_circle_bounds(center, radius, style_.transform, chromatic ? 3.5 : 1.0);
        if (chromatic) {
            // Fast stroke-free dual-contrast concentric circles (zero stroke tessellation!)
            const Tvg_Matrix m = to_tvg_matrix(style_.transform);
            const float dr = static_cast<float>(std::clamp(1.6 / current_scale(), 0.25, 10.0));
            const float r_in = static_cast<float>(radius);
            const float r_out = r_in + dr;
            Tvg_Paint *halo = tvg_shape_new();
            if (halo) {
                const bool ok =
                    tvg_shape_append_circle(halo, static_cast<float>(center.x), static_cast<float>(center.y),
                                            r_out, r_out) == TVG_RESULT_SUCCESS &&
                    tvg_paint_set_transform(halo, &m) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_fill_color(halo, 0, 0, 0, 255) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_stroke_width(halo, 0.0f) == TVG_RESULT_SUCCESS &&
                    push_paint(halo, b);
                if (!ok) tvg_paint_del(halo);
            }
            Tvg_Paint *fill = tvg_shape_new();
            if (fill) {
                const bool ok =
                    tvg_shape_append_circle(fill, static_cast<float>(center.x), static_cast<float>(center.y),
                                            r_in, r_in) == TVG_RESULT_SUCCESS &&
                    tvg_paint_set_transform(fill, &m) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_fill_color(fill, 255, 255, 255, 255) == TVG_RESULT_SUCCESS &&
                    tvg_shape_set_stroke_width(fill, 0.0f) == TVG_RESULT_SUCCESS &&
                    push_paint(fill, b);
                if (!ok) tvg_paint_del(fill);
            }
            return;
        }
        Tvg_Paint *circle = tvg_shape_new();
        if (!circle) return;
        const bool ok =
            tvg_shape_append_circle(circle,
                                    static_cast<float>(center.x),
                                    static_cast<float>(center.y),
                                    static_cast<float>(radius),
                                    static_cast<float>(radius)) == TVG_RESULT_SUCCESS &&
            apply_fill_style(circle, false) &&
            push_paint(circle, b);
        if (!ok) tvg_paint_del(circle);
    }

    void draw_polygon(const expression::Vec2 *points, int count) override {
        if (!points || count < 3 || !frame_scene_) return;
        const double eff_a = std::clamp(style_.fill_opacity, 0.0, 1.0) * (style_.fill.a / 255.0);
        if (!style_.gradient_enabled && eff_a < 0.04) return;

        const bool chromatic = is_chromatic_fill();
        if (static_cast<size_t>(count + 1) <= kBatchCmdCap &&
            static_cast<size_t>(count) <= kBatchPtCap) {
            auto &cmds = batch_cmds_;
            auto &pts = batch_pts_;
            double min_x = 1e9, min_y = 1e9, max_x = -1e9, max_y = -1e9;
            bool finite = true;
            for (int i = 0; i < count; ++i) {
                cmds[static_cast<size_t>(i)] = (i == 0) ? TVG_PATH_COMMAND_MOVE_TO : TVG_PATH_COMMAND_LINE_TO;
                pts[static_cast<size_t>(i)] = {static_cast<float>(points[i].x), static_cast<float>(points[i].y)};
                double x = 0.0, y = 0.0;
                if (xform_pt(style_.transform, points[i], x, y)) {
                    min_x = std::min(min_x, x);
                    min_y = std::min(min_y, y);
                    max_x = std::max(max_x, x);
                    max_y = std::max(max_y, y);
                } else {
                    finite = false;
                }
            }
            cmds[static_cast<size_t>(count)] = TVG_PATH_COMMAND_CLOSE;
            const int pad = chromatic ? (kBoundsPad + 3) : kBoundsPad;
            PixelBounds b = finite
                ? PixelBounds{static_cast<int>(std::floor(min_x - pad)),
                              static_cast<int>(std::floor(min_y - pad)),
                              static_cast<int>(std::ceil(max_x + pad)),
                              static_cast<int>(std::ceil(max_y + pad))}
                : full_vp_bounds();
            b.clamp();

            Tvg_Paint *poly = tvg_shape_new();
            if (!poly) return;
            const bool ok =
                tvg_shape_append_path(poly, cmds.data(), static_cast<uint32_t>(count + 1),
                                      pts.data(), static_cast<uint32_t>(count)) == TVG_RESULT_SUCCESS &&
                apply_fill_style(poly, chromatic) &&
                push_paint(poly, b);
            if (!ok) tvg_paint_del(poly);
            return;
        }
        expression::Path p;
        p.move_to(points[0].x, points[0].y);
        for (int i = 1; i < count; ++i) p.line_to(points[i].x, points[i].y);
        p.close();
        fill_path(p);
    }

private:
    static bool is_chromatic_color(expression::Color c) {
        const int hi = std::max({static_cast<int>(c.r), static_cast<int>(c.g), static_cast<int>(c.b)});
        const int lo = std::min({static_cast<int>(c.r), static_cast<int>(c.g), static_cast<int>(c.b)});
        return (hi - lo) >= 24;
    }

    static bool is_blush_color(expression::Color c) {
        return c.r >= 220 && c.g <= 140 && c.b <= 120;
    }

    static bool is_light_neutral(expression::Color c) {
        return !is_chromatic_color(c) && c.r >= 210 && c.g >= 210 && c.b >= 200;
    }

    bool is_chromatic_fill() const {
        return style_.gradient_enabled || is_chromatic_color(style_.fill);
    }

    double current_scale() const {
        const double sx = std::hypot(style_.transform.a, style_.transform.b);
        const double sy = std::hypot(style_.transform.c, style_.transform.d);
        return std::max(0.05, (sx + sy) * 0.5);
    }

    bool apply_fill_style(Tvg_Paint *shape, bool chromatic) {
        const Tvg_Matrix m = to_tvg_matrix(style_.transform);
        if (tvg_paint_set_transform(shape, &m) != TVG_RESULT_SUCCESS) return false;

        // 1. Eyes inside clipped black body -> pure solid WHITE
        if (clip_active_ && !style_.gradient_enabled && is_light_neutral(style_.fill)) {
            return tvg_shape_set_fill_color(shape, 255, 255, 255, 255) == TVG_RESULT_SUCCESS &&
                   tvg_shape_set_stroke_width(shape, 0.0f) == TVG_RESULT_SUCCESS;
        }

        // 2. Chromatic accents (hearts, sparkles, confetti, spin-trail ribbons, badge):
        //    WHITE fill + crisp BLACK outline (single-pass bevel join for high FPS!)
        if (chromatic) {
            const float sw = static_cast<float>(std::clamp(1.6 / current_scale(), 0.22, 14.0));
            return tvg_shape_set_fill_color(shape, 255, 255, 255, 255) == TVG_RESULT_SUCCESS &&
                   tvg_shape_set_stroke_color(shape, 0, 0, 0, 255) == TVG_RESULT_SUCCESS &&
                   tvg_shape_set_stroke_width(shape, sw) == TVG_RESULT_SUCCESS &&
                   tvg_shape_set_stroke_join(shape, TVG_STROKE_JOIN_BEVEL) == TVG_RESULT_SUCCESS;
        }

        // 3. Body, overlays (dots/orbit/radar/pencil/etc.), hop shadow, cognitive hints -> solid BLACK
        return tvg_shape_set_fill_color(shape, 0, 0, 0, 255) == TVG_RESULT_SUCCESS &&
               tvg_shape_set_stroke_width(shape, 0.0f) == TVG_RESULT_SUCCESS;
    }

    bool push_paint(Tvg_Paint *paint, const PixelBounds &b) {
        if (!paint || !frame_scene_) return false;
        Tvg_Paint *target = (clip_active_ && clip_scene_) ? clip_scene_ : frame_scene_;
        if (tvg_scene_push(target, paint) != TVG_RESULT_SUCCESS) return false;
        if (b.valid()) {
            frame_bounds_.include(clip_active_ ? intersect_bounds(b, clip_bounds_) : b);
        }
        return true;
    }

    void fill_rect_fast(int x0, int y0, int w, int h, uint32_t col, PixelBounds &bounds) {
        const int x1 = std::clamp(x0, 0, kVpW - 1);
        const int y1 = std::clamp(y0, 0, kVpH - 1);
        const int x2 = std::clamp(x0 + w - 1, 0, kVpW - 1);
        const int y2 = std::clamp(y0 + h - 1, 0, kVpH - 1);
        if (x1 > x2 || y1 > y2) return;
        for (int y = y1; y <= y2; ++y) {
            uint32_t *row = argb_ + static_cast<size_t>(y) * kVpW;
            for (int x = x1; x <= x2; ++x) row[x] = col;
        }
        bounds.include({x1, y1, x2, y2});
    }

    void stroke_rect_fast(int x0, int y0, int w, int h, int thick, uint32_t col, PixelBounds &bounds) {
        fill_rect_fast(x0, y0, w, thick, col, bounds);
        fill_rect_fast(x0, y0 + h - thick, w, thick, col, bounds);
        fill_rect_fast(x0, y0, thick, h, col, bounds);
        fill_rect_fast(x0 + w - thick, y0, thick, h, col, bounds);
    }

    void draw_side_mic_bars_fast(uint8_t lvl, bool active_capture, double t_sec, PixelBounds &bounds) {
        constexpr uint32_t kBlack = 0xFF000000u;
        constexpr uint32_t kWhite = 0xFFFFFFFFu;
        const int cy = kVpH / 2;
        const float pulse = active_capture ? (0.85f + 0.25f * std::sin(static_cast<float>(t_sec) * 9.0f)) : 1.0f;
        for (int b = 0; b < 3; ++b) {
            const float wave = active_capture
                                   ? (0.65f + 0.35f * std::sin(static_cast<float>(t_sec) * 10.0f - b * 0.9f))
                                   : 1.0f;
            const int h = std::clamp(static_cast<int>((10 + (static_cast<int>(lvl) * (b + 2)) / 8) * pulse * wave), 10, 62);
            const bool filled = active_capture || (static_cast<int>(lvl) >= b * 22 + 8);
            const int xs[2] = {12 + b * 10, kVpW - 18 - b * 10};
            for (int side = 0; side < 2; ++side) {
                const int y0 = cy - h / 2;
                if (filled) {
                    fill_rect_fast(xs[side], y0, 6, h, kBlack, bounds);
                } else {
                    fill_rect_fast(xs[side], y0, 6, h, kWhite, bounds);
                    stroke_rect_fast(xs[side], y0, 6, h, 2, kBlack, bounds);
                }
            }
        }
    }

    void draw_speaking_waves_fast(uint8_t spk_lvl, double t_sec, PixelBounds &bounds) {
        constexpr uint32_t kBlack = 0xFF000000u;
        const int cy = kVpH / 2;
        const float amp = std::max(0.32f, static_cast<float>(spk_lvl) / 100.0f);
        for (int b = 0; b < 3; ++b) {
            const float osc = 0.50f + 0.50f * std::sin(static_cast<float>(t_sec) * 13.5f + static_cast<float>(b) * 1.45f);
            const int h = std::clamp(static_cast<int>(12.0f + amp * (26.0f + 34.0f * osc)), 10, 72);
            const int xs[2] = {14 + b * 10, kVpW - 20 - b * 10};
            for (int side = 0; side < 2; ++side) {
                fill_rect_fast(xs[side], cy - h / 2, 6, h, kBlack, bounds);
            }
        }
    }

    void draw_muted_badge_fast(PixelBounds &bounds) {
        constexpr uint32_t kBlack = 0xFF000000u;
        constexpr uint32_t kWhite = 0xFFFFFFFFu;
        fill_rect_fast(kVpW - 46, 8, 38, 22, kWhite, bounds);
        stroke_rect_fast(kVpW - 46, 8, 38, 22, 2, kBlack, bounds);
        for (int i = 0; i <= 22; ++i) {
            const int x = (kVpW - 38) + i;
            const int y = 24 - (i * 10) / 22;
            fill_rect_fast(x, y - 1, 2, 3, kBlack, bounds);
        }
    }

    uint32_t *argb_ = nullptr;
    Tvg_Canvas *canvas_ = nullptr;
    Tvg_Paint *frame_scene_ = nullptr;
    Tvg_Paint *clip_scene_ = nullptr;
    bool clip_active_ = false;
    Style style_{};
    std::array<Style, kStyleDepth> stack_{};
    int stack_size_ = 0;
    PixelBounds frame_bounds_{};
    PixelBounds prev_bounds_{};
    PixelBounds clip_bounds_{};
    PixelBounds last_dirty_{};
    bool first_frame_ = true;
    bool hud_muted_ = false;
    uint8_t hud_mic_level_ = 0;
    uint8_t hud_spk_level_ = 0;
    float hud_spk_env_ = 0.0f;
    bool hud_animate_face_ = false;
    VoiceVisualPhase hud_phase_ = VoiceVisualPhase::Idle;
    double hud_clock_sec_ = 0.0;
    // Reusable scratch buffers in PSRAM/heap (avoid putting 3.2 KiB arrays on task stacks)
    std::array<Tvg_Path_Command, kBatchCmdCap> batch_cmds_{};
    std::array<Tvg_Point, kBatchPtCap> batch_pts_{};
};

/**
 * Optional monochrome Kawaii Face skin (inspired by 0015/lvgl_kawaii_face),
 * sharing the exact 320x196 PSRAM ThorVG canvas & dirty-rect packing.
 * Renders all 39 semantic states + 10 one-shot effects with high monochrome contrast.
 */
struct KawaiiRenderer {
    uint32_t *argb = nullptr;
    Tvg_Canvas *canvas = nullptr;
    PixelBounds prev_bounds{};
    PixelBounds last_dirty{};
    bool first_frame = true;

    void invalidate_full() {
        first_frame = true;
        prev_bounds.reset();
    }

    void render(expression::LegacyState st,
                bool has_fx,
                expression::Effect fx,
                double fx_t_sec,
                double t_sec,
                bool muted,
                uint8_t mic_level,
                uint8_t spk_level,
                VoiceVisualPhase phase,
                bool speaking) {
        PixelBounds to_clear = first_frame ? full_vp_bounds() : prev_bounds;
        clear_vp_rect_white(argb, to_clear);

        Tvg_Paint *scene = tvg_scene_new();
        if (!scene) return;

        float tx = 0.0f;
        float ty = std::sin(static_cast<float>(t_sec) * 2.6f) * 2.5f;
        if (speaking) {
            ty = std::sin(static_cast<float>(t_sec) * 14.0f) * 3.0f;
        }
        if (has_fx) {
            if (fx == expression::Effect::Shake && fx_t_sec < 0.6) {
                tx += std::sin(static_cast<float>(fx_t_sec) * 48.0f) *
                      std::exp(-static_cast<float>(fx_t_sec) * 5.0f) * 12.0f;
            } else if (fx == expression::Effect::Hop && fx_t_sec < 1.35) {
                ty -= std::fabs(std::sin(static_cast<float>(fx_t_sec) * 9.5f)) * 14.0f;
            } else if ((fx == expression::Effect::SpinTrail || fx == expression::Effect::SpinCut ||
                        fx == expression::Effect::SpinDown) && fx_t_sec < 1.2) {
                tx += std::cos(static_cast<float>(fx_t_sec) * 16.0f) * 8.0f;
            }
        }

        const float cx = 160.0f + tx;
        const float cy = 99.0f + ty;
        const float head_w = 186.0f;
        const float head_h = 144.0f;

        // Crisp rounded kawaii face frame
        Tvg_Paint *head = tvg_shape_new();
        tvg_shape_append_rect(head, cx - head_w * 0.5f, cy - head_h * 0.5f, head_w, head_h, 46.0f, 46.0f);
        tvg_shape_set_fill_color(head, 255, 255, 255, 255);
        tvg_shape_set_stroke_color(head, 0, 0, 0, 255);
        tvg_shape_set_stroke_width(head, 4.5f);
        tvg_scene_push(scene, head);

        const bool blink = (std::fmod(t_sec, 3.1) > 2.94) &&
                           st != expression::LegacyState::Surprised &&
                           st != expression::LegacyState::Alerting;

        float gaze_x = 0.0f;
        if (st == expression::LegacyState::Thinking || st == expression::LegacyState::Searching ||
            st == expression::LegacyState::Curious || st == expression::LegacyState::Confused ||
            st == expression::LegacyState::Suspicious || st == expression::LegacyState::Orbit) {
            gaze_x = std::sin(static_cast<float>(t_sec) * 2.4f) * 8.0f;
        }

        const float eye_y = cy - 14.0f;
        for (int side = -1; side <= 1; side += 2) {
            const float ex = cx + static_cast<float>(side) * 40.0f + gaze_x;
            Tvg_Paint *eye = tvg_shape_new();
            if (muted || st == expression::LegacyState::Alerting || st == expression::LegacyState::PoweringDown) {
                // X eyes
                tvg_shape_move_to(eye, ex - 12.0f, eye_y - 10.0f);
                tvg_shape_line_to(eye, ex + 12.0f, eye_y + 10.0f);
                tvg_shape_move_to(eye, ex + 12.0f, eye_y - 10.0f);
                tvg_shape_line_to(eye, ex - 12.0f, eye_y + 10.0f);
                tvg_shape_set_stroke_color(eye, 0, 0, 0, 255);
                tvg_shape_set_stroke_width(eye, 4.5f);
                tvg_shape_set_stroke_cap(eye, TVG_STROKE_CAP_ROUND);
            } else if (st == expression::LegacyState::Happy || st == expression::LegacyState::Laughing ||
                       st == expression::LegacyState::Celebrate || st == expression::LegacyState::Excited ||
                       st == expression::LegacyState::Proud || st == expression::LegacyState::Humming) {
                // Happy ^ ^ arches
                tvg_shape_move_to(eye, ex - 15.0f, eye_y + 6.0f);
                tvg_shape_cubic_to(eye, ex - 7.0f, eye_y - 14.0f, ex + 7.0f, eye_y - 14.0f, ex + 15.0f, eye_y + 6.0f);
                tvg_shape_set_stroke_color(eye, 0, 0, 0, 255);
                tvg_shape_set_stroke_width(eye, 5.0f);
                tvg_shape_set_stroke_cap(eye, TVG_STROKE_CAP_ROUND);
            } else if (st == expression::LegacyState::Sleeping || st == expression::LegacyState::Drowsy ||
                       st == expression::LegacyState::Bored || blink ||
                       (st == expression::LegacyState::Playful && side == 1)) {
                // Closed / winking curve
                tvg_shape_move_to(eye, ex - 15.0f, eye_y);
                tvg_shape_cubic_to(eye, ex - 5.0f, eye_y + 7.0f, ex + 5.0f, eye_y + 7.0f, ex + 15.0f, eye_y);
                tvg_shape_set_stroke_color(eye, 0, 0, 0, 255);
                tvg_shape_set_stroke_width(eye, 4.5f);
                tvg_shape_set_stroke_cap(eye, TVG_STROKE_CAP_ROUND);
            } else if (st == expression::LegacyState::Surprised || st == expression::LegacyState::Scared) {
                // Big shocked O eyes
                tvg_shape_append_circle(eye, ex, eye_y, 15.0f, 17.0f);
                tvg_shape_set_fill_color(eye, 255, 255, 255, 255);
                tvg_shape_set_stroke_color(eye, 0, 0, 0, 255);
                tvg_shape_set_stroke_width(eye, 4.0f);
                tvg_scene_push(scene, eye);
                Tvg_Paint *pupil = tvg_shape_new();
                tvg_shape_append_circle(pupil, ex, eye_y, 5.0f, 5.0f);
                tvg_shape_set_fill_color(pupil, 0, 0, 0, 255);
                tvg_scene_push(scene, pupil);
                eye = nullptr;
            } else {
                // Large expressive kawaii oval eyes with dual specular highlights
                const float eh = (st == expression::LegacyState::Listening) ? 20.0f : 17.0f;
                tvg_shape_append_circle(eye, ex, eye_y, 14.0f, eh);
                tvg_shape_set_fill_color(eye, 0, 0, 0, 255);
                tvg_scene_push(scene, eye);

                Tvg_Paint *h1 = tvg_shape_new();
                tvg_shape_append_circle(h1, ex - 4.5f, eye_y - 5.5f, 4.8f, 4.8f);
                tvg_shape_set_fill_color(h1, 255, 255, 255, 255);
                tvg_scene_push(scene, h1);

                Tvg_Paint *h2 = tvg_shape_new();
                tvg_shape_append_circle(h2, ex + 4.0f, eye_y + 5.0f, 2.4f, 2.4f);
                tvg_shape_set_fill_color(h2, 255, 255, 255, 255);
                tvg_scene_push(scene, h2);

                if (st == expression::LegacyState::Angry || st == expression::LegacyState::Suspicious ||
                    st == expression::LegacyState::Sad) {
                    Tvg_Paint *brow = tvg_shape_new();
                    const float dy = (st == expression::LegacyState::Sad) ? -6.0f : 6.0f;
                    tvg_shape_move_to(brow, ex - 15.0f, eye_y - 24.0f - static_cast<float>(side) * dy * 0.5f);
                    tvg_shape_line_to(brow, ex + 15.0f, eye_y - 24.0f + static_cast<float>(side) * dy * 0.5f);
                    tvg_shape_set_stroke_color(brow, 0, 0, 0, 255);
                    tvg_shape_set_stroke_width(brow, 4.0f);
                    tvg_shape_set_stroke_cap(brow, TVG_STROKE_CAP_ROUND);
                    tvg_scene_push(scene, brow);
                }
                eye = nullptr;
            }
            if (eye) tvg_scene_push(scene, eye);
        }

        // Cute anime cheek blush lines on happy/shy/excited/shake
        if (st == expression::LegacyState::Shy || st == expression::LegacyState::Happy ||
            st == expression::LegacyState::Laughing || st == expression::LegacyState::Playful ||
            (has_fx && fx == expression::Effect::Shake)) {
            for (int side = -1; side <= 1; side += 2) {
                for (int k = -1; k <= 1; ++k) {
                    Tvg_Paint *bl = tvg_shape_new();
                    const float bx = cx + static_cast<float>(side) * 60.0f + static_cast<float>(k) * 5.0f;
                    tvg_shape_move_to(bl, bx + 2.0f, cy + 5.0f);
                    tvg_shape_line_to(bl, bx - 2.0f, cy + 14.0f);
                    tvg_shape_set_stroke_color(bl, 0, 0, 0, 255);
                    tvg_shape_set_stroke_width(bl, 2.2f);
                    tvg_scene_push(scene, bl);
                }
            }
        }

        // Expressive kawaii mouth
        const float my = cy + 28.0f;
        Tvg_Paint *mouth = tvg_shape_new();
        if (speaking || st == expression::LegacyState::Dictating) {
            const float env = std::max(0.28f, static_cast<float>(spk_level) / 100.0f);
            const float open = 5.0f + env * (6.0f + std::fabs(std::sin(static_cast<float>(t_sec) * 13.0f)) * 12.0f);
            tvg_shape_append_rect(mouth, cx - 18.0f, my - open * 0.5f, 36.0f, open, 8.0f, 8.0f);
            tvg_shape_set_fill_color(mouth, 0, 0, 0, 255);
        } else if (st == expression::LegacyState::Happy || st == expression::LegacyState::Laughing ||
                   st == expression::LegacyState::Playful || st == expression::LegacyState::Celebrate) {
            // Cute cat 'w' smile
            tvg_shape_move_to(mouth, cx - 18.0f, my - 2.0f);
            tvg_shape_cubic_to(mouth, cx - 12.0f, my + 12.0f, cx - 3.0f, my + 10.0f, cx, my);
            tvg_shape_cubic_to(mouth, cx + 3.0f, my + 10.0f, cx + 12.0f, my + 12.0f, cx + 18.0f, my - 2.0f);
            tvg_shape_set_stroke_color(mouth, 0, 0, 0, 255);
            tvg_shape_set_stroke_width(mouth, 4.0f);
            tvg_shape_set_stroke_cap(mouth, TVG_STROKE_CAP_ROUND);
        } else if (st == expression::LegacyState::Surprised || st == expression::LegacyState::Scared) {
            tvg_shape_append_circle(mouth, cx, my + 2.0f, 8.0f, 10.0f);
            tvg_shape_set_fill_color(mouth, 255, 255, 255, 255);
            tvg_shape_set_stroke_color(mouth, 0, 0, 0, 255);
            tvg_shape_set_stroke_width(mouth, 3.5f);
        } else if (st == expression::LegacyState::Sad || st == expression::LegacyState::Angry) {
            tvg_shape_move_to(mouth, cx - 15.0f, my + 7.0f);
            tvg_shape_cubic_to(mouth, cx - 5.0f, my - 5.0f, cx + 5.0f, my - 5.0f, cx + 15.0f, my + 7.0f);
            tvg_shape_set_stroke_color(mouth, 0, 0, 0, 255);
            tvg_shape_set_stroke_width(mouth, 4.0f);
            tvg_shape_set_stroke_cap(mouth, TVG_STROKE_CAP_ROUND);
        } else if (st == expression::LegacyState::Thinking || st == expression::LegacyState::Working ||
                   st == expression::LegacyState::Searching || st == expression::LegacyState::Loading ||
                   st == expression::LegacyState::Progress) {
            // Animated thinking/progress dots
            tvg_paint_del(mouth);
            mouth = nullptr;
            const int active_dot = static_cast<int>(t_sec * 4.0) % 3;
            for (int d = 0; d < 3; ++d) {
                Tvg_Paint *dot = tvg_shape_new();
                tvg_shape_append_circle(dot, cx - 18.0f + d * 18.0f, my, 5.0f, 5.0f);
                if (d == active_dot) {
                    tvg_shape_set_fill_color(dot, 0, 0, 0, 255);
                } else {
                    tvg_shape_set_fill_color(dot, 255, 255, 255, 255);
                    tvg_shape_set_stroke_color(dot, 0, 0, 0, 255);
                    tvg_shape_set_stroke_width(dot, 2.5f);
                }
                tvg_scene_push(scene, dot);
            }
        } else {
            tvg_shape_move_to(mouth, cx - 14.0f, my);
            tvg_shape_cubic_to(mouth, cx - 6.0f, my + 8.0f, cx + 6.0f, my + 8.0f, cx + 14.0f, my);
            tvg_shape_set_stroke_color(mouth, 0, 0, 0, 255);
            tvg_shape_set_stroke_width(mouth, 3.8f);
            tvg_shape_set_stroke_cap(mouth, TVG_STROKE_CAP_ROUND);
        }
        if (mouth) tvg_scene_push(scene, mouth);

        // One-shot kawaii effect overlays (all 10 effects produce crisp visible geometry)
        if (has_fx && fx_t_sec >= 0.0) {
            const float ft = static_cast<float>(fx_t_sec);
            if (fx == expression::Effect::Ripple || fx == expression::Effect::Shockwave) {
                const float r = 74.0f + std::fmod(ft * 60.0f, 22.0f);
                Tvg_Paint *ring = tvg_shape_new();
                tvg_shape_append_circle(ring, cx, cy, r * 1.25f, r * 0.96f);
                tvg_shape_set_fill_color(ring, 0, 0, 0, 0);
                tvg_shape_set_stroke_color(ring, 0, 0, 0, 255);
                tvg_shape_set_stroke_width(ring, (fx == expression::Effect::Shockwave) ? 4.0f : 2.5f);
                tvg_scene_push(scene, ring);
            } else if (fx == expression::Effect::Hearts) {
                for (int i = 0; i < 4; ++i) {
                    const float hx = (i % 2 == 0) ? (cx - 114.0f) : (cx + 114.0f);
                    const float hy = cy + 36.0f - static_cast<float>(i) * 18.0f - std::fmod(ft * 40.0f, 24.0f);
                    Tvg_Paint *ht = tvg_shape_new();
                    tvg_shape_append_circle(ht, hx - 4.0f, hy, 5.0f, 5.0f);
                    tvg_shape_append_circle(ht, hx + 4.0f, hy, 5.0f, 5.0f);
                    tvg_shape_set_fill_color(ht, 0, 0, 0, 255);
                    tvg_scene_push(scene, ht);
                }
            } else if (fx == expression::Effect::Sparkle || fx == expression::Effect::Fireworks ||
                       fx == expression::Effect::SpinTrail || fx == expression::Effect::SpinDown ||
                       fx == expression::Effect::SpinCut) {
                for (int i = 0; i < 6; ++i) {
                    const float ang = static_cast<float>(i) * 1.0472f + ft * 4.0f;
                    const float sx = cx + std::cos(ang) * 116.0f;
                    const float sy = cy + std::sin(ang) * 78.0f;
                    Tvg_Paint *sp = tvg_shape_new();
                    tvg_shape_move_to(sp, sx - 7.0f, sy);
                    tvg_shape_line_to(sp, sx + 7.0f, sy);
                    tvg_shape_move_to(sp, sx, sy - 7.0f);
                    tvg_shape_line_to(sp, sx, sy + 7.0f);
                    tvg_shape_set_stroke_color(sp, 0, 0, 0, 255);
                    tvg_shape_set_stroke_width(sp, 2.8f);
                    tvg_scene_push(scene, sp);
                }
            }
        }

        // Phase-specific side bars for kawaii skin (Thinking/Tool already draws 3 center dots as mouth)
        if (!muted) {
            if (phase == VoiceVisualPhase::Speaking) {
                const float amp = std::max(0.32f, static_cast<float>(spk_level) / 100.0f);
                for (int b = 0; b < 3; ++b) {
                    const float osc = 0.5f + 0.5f * std::sin(static_cast<float>(t_sec) * 13.0f + b * 1.4f);
                    const int h = std::clamp(static_cast<int>(12.0f + amp * (24.0f + 30.0f * osc)), 10, 66);
                    Tvg_Paint *bl = tvg_shape_new();
                    tvg_shape_append_rect(bl, 12.0f + b * 10.0f, cy - h * 0.5f, 6.0f, static_cast<float>(h), 2.5f, 2.5f);
                    tvg_shape_set_fill_color(bl, 0, 0, 0, 255);
                    tvg_scene_push(scene, bl);
                    Tvg_Paint *br = tvg_shape_new();
                    tvg_shape_append_rect(br, kVpW - 18.0f - b * 10.0f, cy - h * 0.5f, 6.0f, static_cast<float>(h), 2.5f, 2.5f);
                    tvg_shape_set_fill_color(br, 0, 0, 0, 255);
                    tvg_scene_push(scene, br);
                }
            } else if (phase == VoiceVisualPhase::Capturing ||
                       (phase == VoiceVisualPhase::Listening && mic_level > 5)) {
                const uint8_t eff_mic = (phase == VoiceVisualPhase::Capturing) ? std::max<uint8_t>(mic_level, 28u) : mic_level;
                for (int b = 0; b < 3; ++b) {
                    const int h = std::min(56, 10 + (static_cast<int>(eff_mic) * (b + 2)) / 9);
                    Tvg_Paint *bl = tvg_shape_new();
                    tvg_shape_append_rect(bl, 12.0f + b * 10.0f, cy - h * 0.5f, 6.0f, static_cast<float>(h), 2.0f, 2.0f);
                    tvg_shape_set_fill_color(bl, 0, 0, 0, 255);
                    tvg_scene_push(scene, bl);
                    Tvg_Paint *br = tvg_shape_new();
                    tvg_shape_append_rect(br, kVpW - 18.0f - b * 10.0f, cy - h * 0.5f, 6.0f, static_cast<float>(h), 2.0f, 2.0f);
                    tvg_shape_set_fill_color(br, 0, 0, 0, 255);
                    tvg_scene_push(scene, br);
                }
            }
        }

        const PixelBounds frame_b = full_vp_bounds();
        if (tvg_canvas_set_viewport(canvas, 0, 0, kVpW, kVpH) == TVG_RESULT_SUCCESS &&
            tvg_canvas_push(canvas, scene) == TVG_RESULT_SUCCESS) {
            if (tvg_canvas_draw(canvas) == TVG_RESULT_SUCCESS) {
                tvg_canvas_sync(canvas);
            }
            tvg_canvas_clear(canvas, true);
        } else {
            tvg_paint_del(scene);
        }
        last_dirty = frame_b;
        prev_bounds = frame_b;
        first_frame = false;
    }
};

struct BotEmotionState {
    bool inited = false;
    uint32_t *argb = nullptr;
    Tvg_Canvas *canvas = nullptr;
    expression::CharacterEngine *engine = nullptr;
    RlcdMonoRenderer *mono = nullptr;
    KawaiiRenderer kawaii{};

    bot_emotion_skin_t skin = BOT_EMOTION_SKIN_BOT;
    expression::LegacyState kawaii_state = expression::LegacyState::Idle;
    bool kawaii_has_fx = false;
    expression::Effect kawaii_fx = expression::Effect::Sparkle;
    double kawaii_fx_t0 = 0.0;
    double kawaii_clock_sec = 0.0;

    bool muted = false;
    uint8_t mic_level = 0;
    uint8_t spk_level = 0;
    VoiceVisualPhase phase = VoiceVisualPhase::Idle;
    bool speaking = false;
    uint32_t last_effect_seq = 0;

    // Deduplicate state transitions so animation ticks NEVER reset eye/pose timers!
    bool applied_valid = false;
    expression::LegacyState applied_legacy = expression::LegacyState::Idle;
};

static BotEmotionState s_be{};

bool parse_expression_with_aliases(std::string_view name, expression::LegacyState &out) {
    if (expression::parse_legacy_state(name, out)) return true;
    // M3a & dsh-pet compatibility aliases
    if (name == "neutral") { out = expression::LegacyState::Idle; return true; }
    if (name == "speaking") { out = expression::LegacyState::Dictating; return true; }
    if (name == "sleepy") { out = expression::LegacyState::Drowsy; return true; }
    if (name == "wink") { out = expression::LegacyState::Playful; return true; }
    if (name == "error") { out = expression::LegacyState::Alerting; return true; }
    if (name == "muted") { out = expression::LegacyState::Sleeping; return true; }
    if (name == "concerned") { out = expression::LegacyState::Suspicious; return true; }
    if (name == "listening") { out = expression::LegacyState::Listening; return true; }
    if (name == "capturing") { out = expression::LegacyState::Listening; return true; }
    return false;
}

void measure_argb_viewport(const uint32_t *argb,
                           uint32_t &out_black,
                           int16_t &min_x, int16_t &min_y,
                           int16_t &max_x, int16_t &max_y) {
    out_black = 0;
    min_x = kVpW;
    min_y = kVpH;
    max_x = -1;
    max_y = -1;
    for (int y = 0; y < kVpH; ++y) {
        const uint32_t *row = argb + static_cast<size_t>(y) * kVpW;
        for (int x = 0; x < kVpW; ++x) {
            if (!is_white_argb(row[x])) {
                ++out_black;
                if (x < min_x) min_x = static_cast<int16_t>(x);
                if (x > max_x) max_x = static_cast<int16_t>(x);
                if (y < min_y) min_y = static_cast<int16_t>(y);
                if (y > max_y) max_y = static_cast<int16_t>(y);
            }
        }
    }
}

} // namespace

extern "C" {

esp_err_t bot_emotion_init(void) {
    if (s_be.inited) return ESP_OK;

    const size_t canvas_bytes = static_cast<size_t>(kVpW) * static_cast<size_t>(kVpH) * sizeof(uint32_t);
    s_be.argb = static_cast<uint32_t *>(
        heap_caps_aligned_alloc(64, canvas_bytes, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (!s_be.argb) {
        ESP_LOGE(kTag, "Failed to allocate %u B PSRAM canvas", static_cast<unsigned>(canvas_bytes));
        return ESP_ERR_NO_MEM;
    }
    std::memset(s_be.argb, 0xFF, canvas_bytes);

    tvg_engine_init(TVG_ENGINE_SW, 0);
    s_be.canvas = tvg_swcanvas_create();
    if (!s_be.canvas ||
        tvg_swcanvas_set_target(s_be.canvas, s_be.argb, kVpW, kVpW, kVpH,
                                TVG_COLORSPACE_ARGB8888) != TVG_RESULT_SUCCESS) {
        if (s_be.canvas) {
            tvg_canvas_destroy(s_be.canvas);
            s_be.canvas = nullptr;
        }
        heap_caps_free(s_be.argb);
        s_be.argb = nullptr;
        return ESP_FAIL;
    }

    s_be.engine = new (std::nothrow) expression::CharacterEngine(1);
    s_be.mono = new (std::nothrow) RlcdMonoRenderer(s_be.argb, s_be.canvas);
    if (!s_be.engine || !s_be.mono) {
        delete s_be.engine;
        delete s_be.mono;
        s_be.engine = nullptr;
        s_be.mono = nullptr;
        tvg_canvas_destroy(s_be.canvas);
        s_be.canvas = nullptr;
        heap_caps_free(s_be.argb);
        s_be.argb = nullptr;
        return ESP_ERR_NO_MEM;
    }

    s_be.kawaii.argb = s_be.argb;
    s_be.kawaii.canvas = s_be.canvas;
    s_be.inited = true;

    ESP_LOGI(kTag, "BotEmotionLVGL initialized (39 states + 10 fx + kawaii skin, %dx%d=%u B PSRAM)",
             kVpW, kVpH, static_cast<unsigned>(canvas_bytes));
    return ESP_OK;
}

void bot_emotion_set_skin(bot_emotion_skin_t skin) {
    if (s_be.skin != skin) {
        s_be.skin = skin;
        bot_emotion_invalidate_full();
    }
}

bot_emotion_skin_t bot_emotion_parse_skin(const char *name) {
    if (name && (std::strcmp(name, "kawaii") == 0 || std::strcmp(name, "lvgl_kawaii_face") == 0)) {
        return BOT_EMOTION_SKIN_KAWAII;
    }
    return BOT_EMOTION_SKIN_BOT;
}

bot_emotion_skin_t bot_emotion_get_skin(void) {
    return s_be.skin;
}

void bot_emotion_invalidate_full(void) {
    if (s_be.mono) s_be.mono->invalidate_full();
    s_be.kawaii.invalidate_full();
}

const char *bot_emotion_get_state_name(int index) {
    if (index < 0 || index >= expression::kLegacyStateCount) return "";
    return expression::legacy_state_name(static_cast<expression::LegacyState>(index));
}

const char *bot_emotion_get_effect_name(int index) {
    if (index < 0 || index >= expression::kEffectCount) return "";
    return expression::effect_name(static_cast<expression::Effect>(index));
}

bool bot_emotion_set_direct_state(const char *name, bool reset_eyes) {
    if (!s_be.inited || !s_be.engine || !name) return false;
    expression::LegacyState ls = expression::LegacyState::Idle;
    if (!parse_expression_with_aliases(name, ls)) {
        ls = expression::LegacyState::Idle;
        s_be.engine->set_state(ls, reset_eyes);
        s_be.kawaii_state = ls;
        return false;
    }
    s_be.engine->set_state(ls, reset_eyes);
    s_be.kawaii_state = ls;
    return true;
}

bool bot_emotion_play_effect(const char *name) {
    if (!s_be.inited || !s_be.engine || !name || !name[0]) return false;
    expression::Effect fx = expression::Effect::Sparkle;
    if (!expression::parse_effect(name, fx)) return false;
    s_be.engine->play_effect(fx);
    s_be.kawaii_has_fx = true;
    s_be.kawaii_fx = fx;
    s_be.kawaii_fx_t0 = s_be.kawaii_clock_sec;
    return true;
}

void bot_emotion_set_live_levels(uint8_t mic_level_pct, uint8_t spk_level_pct) {
    s_be.mic_level = (mic_level_pct > 100u) ? 100u : mic_level_pct;
    s_be.spk_level = (spk_level_pct > 100u) ? 100u : spk_level_pct;
}

void bot_emotion_reset_voice_state(void) {
    s_be.applied_valid = false;
    s_be.last_effect_seq = 0;
    s_be.mic_level = 0;
    s_be.spk_level = 0;
    s_be.phase = VoiceVisualPhase::Idle;
    s_be.kawaii_has_fx = false;
}

void bot_emotion_apply_voice_state(const char *voice_state,
                                   const char *expression_name,
                                   const char *effect_name_str,
                                   uint32_t effect_seq,
                                   bool muted,
                                   uint8_t mic_level_pct) {
    if (!s_be.inited || !s_be.engine) return;

    const std::string_view vs = voice_state ? std::string_view(voice_state) : std::string_view("listening");
    const std::string_view expr = expression_name ? std::string_view(expression_name) : std::string_view("");

    s_be.muted = muted;
    s_be.mic_level = (mic_level_pct > 100u) ? 100u : mic_level_pct;
    s_be.speaking = (!muted && vs == "speaking");

    // 1. Determine visual voice phase (drives distinct Listening / Capturing / Thinking / Speaking HUD)
    if (muted || vs == "muted") {
        s_be.phase = VoiceVisualPhase::Muted;
    } else if (vs == "error") {
        s_be.phase = VoiceVisualPhase::Error;
    } else if (vs == "waking") {
        s_be.phase = VoiceVisualPhase::Waking;
    } else if (vs == "capturing") {
        s_be.phase = VoiceVisualPhase::Capturing;
    } else if (vs == "thinking") {
        s_be.phase = VoiceVisualPhase::Thinking;
    } else if (vs == "tool") {
        s_be.phase = VoiceVisualPhase::Tool;
    } else if (vs == "speaking") {
        s_be.phase = VoiceVisualPhase::Speaking;
    } else if (vs == "cooldown") {
        s_be.phase = VoiceVisualPhase::Cooldown;
    } else {
        s_be.phase = VoiceVisualPhase::Listening;
    }

    // 2. Determine target full expressive LegacyState:
    //    - Speaking ALWAYS keeps a visible character face + morphing eyes (NEVER falls back to
    //      LegacyState::Dictating, whose "wave" overlay shrinks the face into 5 dots & hides eyes).
    //    - Treat only empty/"neutral" or the active phase's own generic placeholder as generic so
    //      explicit expressions from show_expression / preview / streaming inference ALWAYS apply.
    expression::LegacyState target_ls = expression::LegacyState::Listening;
    if (s_be.phase == VoiceVisualPhase::Muted) {
        target_ls = expression::LegacyState::Sleeping;
    } else if (s_be.phase == VoiceVisualPhase::Error) {
        target_ls = expression::LegacyState::Alerting;
    } else {
        expression::LegacyState explicit_ls = expression::LegacyState::Idle;
        const bool is_phase_placeholder =
            expr.empty() || expr == "neutral" ||
            (s_be.phase == VoiceVisualPhase::Speaking && (expr == "speaking" || expr == "idle")) ||
            (s_be.phase == VoiceVisualPhase::Thinking && expr == "thinking") ||
            (s_be.phase == VoiceVisualPhase::Listening && (expr == "listening" || expr == "idle")) ||
            (s_be.phase == VoiceVisualPhase::Capturing && (expr == "capturing" || expr == "listening")) ||
            (s_be.phase == VoiceVisualPhase::Tool && expr == "working") ||
            (s_be.phase == VoiceVisualPhase::Waking && expr == "waking") ||
            (s_be.phase == VoiceVisualPhase::Cooldown && expr == "idle");
        if (!is_phase_placeholder && parse_expression_with_aliases(expr, explicit_ls)) {
            // Model, user preview, or streaming transcript inference selected an explicit state
            target_ls = explicit_ls;
        } else {
            switch (s_be.phase) {
                case VoiceVisualPhase::Waking:
                    target_ls = expression::LegacyState::Waking;
                    break;
                case VoiceVisualPhase::Capturing:
                    target_ls = expression::LegacyState::Curious;
                    break;
                case VoiceVisualPhase::Thinking:
                    target_ls = expression::LegacyState::Thinking;
                    break;
                case VoiceVisualPhase::Tool:
                    target_ls = (expr == "searching")
                                    ? expression::LegacyState::Searching
                                    : expression::LegacyState::Working;
                    break;
                case VoiceVisualPhase::Speaking:
                    // Keep expressive face with morphing eyes (distinct from Listening & Curious)
                    target_ls = expression::LegacyState::Happy;
                    break;
                case VoiceVisualPhase::Cooldown:
                    target_ls = expression::LegacyState::Idle;
                    break;
                case VoiceVisualPhase::Listening:
                default:
                    target_ls = expression::LegacyState::Listening;
                    break;
            }
        }
    }

    // 3. Transition CharacterEngine ONLY when target_ls actually changes (prevents resetting eyes/timers!)
    if (!s_be.applied_valid || s_be.applied_legacy != target_ls) {
        s_be.engine->set_state(target_ls, false);
        s_be.kawaii_state = target_ls;
        s_be.applied_legacy = target_ls;
        s_be.applied_valid = true;
    }

    if (effect_name_str && effect_name_str[0] &&
        (effect_seq == 0 || effect_seq != s_be.last_effect_seq)) {
        if (effect_seq != 0) s_be.last_effect_seq = effect_seq;
        bot_emotion_play_effect(effect_name_str);
    }
}

bool bot_emotion_step_and_pack(uint32_t delta_us,
                               uint8_t *fb15000,
                               bool force_full_pack,
                               uint32_t *out_render_us,
                               uint32_t *out_pack_us) {
    if (!s_be.inited || !s_be.engine || !s_be.mono || !fb15000) return false;

    const int64_t t0 = esp_timer_get_time();
    s_be.kawaii_clock_sec += static_cast<double>(delta_us) * 1e-6;
    if (s_be.kawaii_has_fx && (s_be.kawaii_clock_sec - s_be.kawaii_fx_t0) > 2.2) {
        s_be.kawaii_has_fx = false;
    }

    PixelBounds dirty{};
    if (s_be.skin == BOT_EMOTION_SKIN_KAWAII) {
        s_be.kawaii.render(s_be.kawaii_state,
                           s_be.kawaii_has_fx,
                           s_be.kawaii_fx,
                           s_be.kawaii_clock_sec - s_be.kawaii_fx_t0,
                           s_be.kawaii_clock_sec,
                           s_be.muted,
                           s_be.mic_level,
                           s_be.spk_level,
                           s_be.phase,
                           s_be.speaking);
        dirty = force_full_pack ? full_vp_bounds() : s_be.kawaii.last_dirty;
    } else {
        s_be.engine->set_capture_level(static_cast<float>(s_be.mic_level) / 100.0f);
        s_be.engine->update(std::chrono::microseconds{delta_us});
        const bool animate_speaking_face =
            (s_be.phase == VoiceVisualPhase::Speaking) &&
            (expression::overlay_kind_name(s_be.applied_legacy) == nullptr);
        s_be.mono->set_voice_hud(s_be.muted, s_be.mic_level, s_be.spk_level, s_be.phase,
                                 s_be.kawaii_clock_sec, animate_speaking_face);
        s_be.engine->render(*s_be.mono);
        dirty = force_full_pack ? full_vp_bounds() : s_be.mono->last_dirty();
    }
    const int64_t t1 = esp_timer_get_time();

    const bool changed = pack_dirty_vp_to_st7305(s_be.argb, dirty, fb15000);
    const int64_t t2 = esp_timer_get_time();

    if (out_render_us) *out_render_us = static_cast<uint32_t>(t1 - t0);
    if (out_pack_us) *out_pack_us = static_cast<uint32_t>(t2 - t1);
    return changed;
}

esp_err_t bot_emotion_audit_catalog(bot_emotion_skin_t skin,
                                    bot_emotion_catalog_audit_t *out) {
    if (!out) return ESP_ERR_INVALID_ARG;
    std::memset(out, 0, sizeof(*out));
    if (bot_emotion_init() != ESP_OK) return ESP_FAIL;

    const bot_emotion_skin_t saved_skin = s_be.skin;
    s_be.skin = skin;
    out->skin = skin;
    out->min_state_black_px = UINT32_MAX;
    out->min_effect_delta_px = UINT32_MAX;

    // 1. Audit all 39 states
    for (int i = 0; i < expression::kLegacyStateCount; ++i) {
        const auto ls = static_cast<expression::LegacyState>(i);
        const char *name = expression::legacy_state_name(ls);
        out->states_checked++;

        s_be.engine->reset(1);
        s_be.engine->set_state(ls, true);
        s_be.kawaii_state = ls;
        s_be.kawaii_has_fx = false;
        s_be.muted = false;
        s_be.phase = VoiceVisualPhase::Idle;
        s_be.mic_level = 0;
        s_be.spk_level = 0;
        s_be.speaking = (ls == expression::LegacyState::Dictating);
        bot_emotion_invalidate_full();

        if (skin == BOT_EMOTION_SKIN_KAWAII) {
            s_be.kawaii.render(ls, false, expression::Effect::Sparkle, 0.0, 0.35, false, 0, 0,
                               VoiceVisualPhase::Idle, ls == expression::LegacyState::Dictating);
        } else {
            s_be.engine->update(std::chrono::milliseconds{450});
            s_be.mono->set_voice_hud(false, 0, 0, VoiceVisualPhase::Idle, 0.35);
            s_be.engine->render(*s_be.mono);
        }

        uint32_t black_px = 0;
        int16_t min_x = 0, min_y = 0, max_x = 0, max_y = 0;
        measure_argb_viewport(s_be.argb, black_px, min_x, min_y, max_x, max_y);

        // Clipping check: non-white ink must stay strictly inside [1..318] x [1..194]
        const bool clipped = (min_x <= 0 || max_x >= kVpW - 1 || min_y <= 0 || max_y >= kVpH - 1);
        const bool ok = (black_px >= 120u) && !clipped;
        if (black_px < out->min_state_black_px) out->min_state_black_px = black_px;
        if (clipped) out->states_clipped++;
        if (ok) {
            out->states_passed++;
        } else if (!out->first_failed[0]) {
            snprintf(out->first_failed, sizeof(out->first_failed), "state:%s", name);
        }
        vTaskDelay(1);
    }

    // 2. Capture idle baseline for effect delta check (using same timestamp)
    const size_t vp_pixels = static_cast<size_t>(kVpW) * static_cast<size_t>(kVpH);
    uint8_t *base_mono = static_cast<uint8_t *>(
        heap_caps_malloc(vp_pixels, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (!base_mono) {
        s_be.skin = saved_skin;
        return ESP_ERR_NO_MEM;
    }

    // Effect sample seek points (chosen near peak visual presence of each effect)
    static constexpr uint32_t kFxSeekMs[expression::kEffectCount] = {
        260,  // fireworks
        420,  // spin-trail
        360,  // ripple
        180,  // shake
        340,  // sparkle
        420,  // hearts
        300,  // shockwave
        220,  // hop
        420,  // spin-down
        320,  // spin-cut
    };

    for (int i = 0; i < expression::kEffectCount; ++i) {
        const auto fx = static_cast<expression::Effect>(i);
        const char *name = expression::effect_name(fx);
        const uint32_t seek_ms = kFxSeekMs[i];
        out->effects_checked++;

        // Render baseline idle at same seek_ms
        s_be.engine->reset(1);
        s_be.engine->set_state(expression::LegacyState::Idle, true);
        bot_emotion_invalidate_full();
        if (skin == BOT_EMOTION_SKIN_KAWAII) {
            s_be.kawaii.render(expression::LegacyState::Idle, false, fx, 0.0, seek_ms / 1000.0, false, 0, 0, VoiceVisualPhase::Idle, false);
        } else {
            s_be.engine->update(std::chrono::milliseconds{seek_ms});
            s_be.mono->set_voice_hud(false, 0, 0, VoiceVisualPhase::Idle, seek_ms / 1000.0);
            s_be.engine->render(*s_be.mono);
        }
        for (size_t p = 0; p < vp_pixels; ++p) {
            base_mono[p] = is_white_argb(s_be.argb[p]);
        }

        // Render idle + effect at seek_ms
        s_be.engine->reset(1);
        s_be.engine->set_state(expression::LegacyState::Idle, true);
        s_be.engine->play_effect(fx);
        bot_emotion_invalidate_full();
        if (skin == BOT_EMOTION_SKIN_KAWAII) {
            s_be.kawaii.render(expression::LegacyState::Idle, true, fx, seek_ms / 1000.0, seek_ms / 1000.0, false, 0, 0, VoiceVisualPhase::Idle, false);
        } else {
            s_be.engine->update(std::chrono::milliseconds{seek_ms});
            s_be.mono->set_voice_hud(false, 0, 0, VoiceVisualPhase::Idle, seek_ms / 1000.0);
            s_be.engine->render(*s_be.mono);
        }

        uint32_t delta_px = 0;
        uint32_t black_px = 0;
        int16_t min_x = 0, min_y = 0, max_x = 0, max_y = 0;
        measure_argb_viewport(s_be.argb, black_px, min_x, min_y, max_x, max_y);
        for (size_t p = 0; p < vp_pixels; ++p) {
            if (is_white_argb(s_be.argb[p]) != base_mono[p]) ++delta_px;
        }

        const bool clipped = (min_x <= 0 || max_x >= kVpW - 1 || min_y <= 0 || max_y >= kVpH - 1);
        const bool ok = (delta_px >= 60u) && !clipped;
        if (delta_px < out->min_effect_delta_px) out->min_effect_delta_px = delta_px;
        if (clipped) out->effects_clipped++;
        if (ok) {
            out->effects_passed++;
        } else if (!out->first_failed[0]) {
            snprintf(out->first_failed, sizeof(out->first_failed), "fx:%s(d=%u)",
                     name, static_cast<unsigned>(delta_px));
        }
        vTaskDelay(1);
    }

    heap_caps_free(base_mono);
    s_be.skin = saved_skin;
    bot_emotion_invalidate_full();

    out->ok = (out->states_passed == expression::kLegacyStateCount) &&
              (out->effects_passed == expression::kEffectCount);
    return ESP_OK;
}

esp_err_t bot_emotion_render_snapshot(bot_emotion_skin_t skin,
                                      const char *state_name,
                                      const char *effect_name_str,
                                      uint32_t seek_ms,
                                      uint8_t *fb15000) {
    if (!fb15000 || bot_emotion_init() != ESP_OK) return ESP_FAIL;

    const bot_emotion_skin_t saved_skin = s_be.skin;
    s_be.skin = skin;
    s_be.muted = false;
    s_be.phase = VoiceVisualPhase::Idle;
    s_be.mic_level = 0;
    s_be.spk_level = 0;

    expression::LegacyState ls = expression::LegacyState::Idle;
    if (state_name && state_name[0]) {
        parse_expression_with_aliases(state_name, ls);
    }
    s_be.engine->reset(1);
    s_be.engine->set_state(ls, true);
    s_be.kawaii_state = ls;
    s_be.kawaii_has_fx = false;

    expression::Effect fx = expression::Effect::Sparkle;
    if (effect_name_str && effect_name_str[0] && expression::parse_effect(effect_name_str, fx)) {
        s_be.engine->play_effect(fx);
        s_be.kawaii_has_fx = true;
        s_be.kawaii_fx = fx;
    }

    bot_emotion_invalidate_full();
    if (skin == BOT_EMOTION_SKIN_KAWAII) {
        s_be.kawaii.render(ls, s_be.kawaii_has_fx, fx, seek_ms / 1000.0, seek_ms / 1000.0,
                           false, 0, 0, VoiceVisualPhase::Idle, ls == expression::LegacyState::Dictating);
    } else {
        s_be.engine->update(std::chrono::milliseconds{seek_ms});
        s_be.mono->set_voice_hud(false, 0, 0, VoiceVisualPhase::Idle, seek_ms / 1000.0);
        s_be.engine->render(*s_be.mono);
    }
    pack_dirty_vp_to_st7305(s_be.argb, full_vp_bounds(), fb15000);

    s_be.skin = saved_skin;
    bot_emotion_invalidate_full();
    return ESP_OK;
}

} // extern "C"
