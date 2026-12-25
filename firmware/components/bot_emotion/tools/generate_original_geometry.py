#!/usr/bin/env python3
"""
Generate 100% original procedural mascot silhouettes and 25 expressive eye contours
for the rlcd-deck BotEmotion vector expression engine.

Copyright 2026 MagicSpirit007
Licensed under the Apache License, Version 2.0.

Usage:
    python tools/generate_original_geometry.py

To customize the mascot silhouette or eye shapes for your own build, edit the
parametric functions below (or substitute your own paths/contours) and re-run
this script to regenerate `upstream/generated/geometry_data.hpp`.
"""

from __future__ import annotations

import math
from pathlib import Path

R = 114.2705
CX = R
CY = R
N_EYE_PTS = 48


def fmt(v: float) -> str:
    return f"{v:.2f}".rstrip("0").rstrip(".") if "." in f"{v:.2f}" else f"{v:.2f}"


def poly_to_svg_path(pts: list[tuple[float, float]]) -> str:
    parts = [f"M{fmt(pts[0][0])} {fmt(pts[0][1])}"]
    for x, y in pts[1:]:
        parts.append(f"L{fmt(x)} {fmt(y)}")
    parts.append("Z")
    return "".join(parts)


def superellipse_pts(rx: float, ry: float, p: float, n: int = 96, cy_off: float = 0.0) -> list[tuple[float, float]]:
    pts: list[tuple[float, float]] = []
    for i in range(n):
        a = 2.0 * math.pi * i / n
        ca, sa = math.cos(a), math.sin(a)
        x = CX + rx * math.copysign(abs(ca) ** (2.0 / p), ca)
        y = CY + cy_off + ry * math.copysign(abs(sa) ** (2.0 / p), sa)
        pts.append((x, y))
    return pts


def rounded_polygon_pts(sides: int, rad: float, corner_round: float, rot_deg: float = 0.0, n_per_edge: int = 16) -> list[tuple[float, float]]:
    rot = math.radians(rot_deg)
    verts = [
        (CX + rad * math.cos(rot + 2.0 * math.pi * k / sides),
         CY + rad * math.sin(rot + 2.0 * math.pi * k / sides))
        for k in range(sides)
    ]
    pts: list[tuple[float, float]] = []
    for k in range(sides):
        p_prev = verts[(k - 1) % sides]
        p_cur = verts[k]
        p_next = verts[(k + 1) % sides]
        v1 = (p_prev[0] - p_cur[0], p_prev[1] - p_cur[1])
        v2 = (p_next[0] - p_cur[0], p_next[1] - p_cur[1])
        a = (p_cur[0] + v1[0] * corner_round, p_cur[1] + v1[1] * corner_round)
        b = (p_cur[0] + v2[0] * corner_round, p_cur[1] + v2[1] * corner_round)
        for j in range(n_per_edge):
            t = j / n_per_edge
            u = 1.0 - t
            # Quadratic Bezier corner blend
            x = u * u * a[0] + 2 * u * t * p_cur[0] + t * t * b[0]
            y = u * u * a[1] + 2 * u * t * p_cur[1] + t * t * b[1]
            pts.append((x, y))
    return pts


def build_shapes() -> list[dict]:
    shapes: list[dict] = []

    def add(name: str, label: str, pts: list[tuple[float, float]],
            face: tuple[float, float, float, float, float, float], tilt: float = 1.0) -> None:
        ys = [p[1] for p in pts]
        rad = max(math.hypot(p[0] - CX, p[1] - CY) for p in pts)
        shapes.append({
            "name": name,
            "label": label,
            "path": poly_to_svg_path(pts),
            "face": face,
            "radius": round(rad, 2),
            "tilt": tilt,
            "top": round(min(ys), 2),
            "bottom": round(max(ys), 2),
        })

    # 0. blob: Friendly pocket-deck rounded squircle (original default mascot silhouette)
    add("blob", "Deck", superellipse_pts(108.0, 100.0, 3.2, 96), (0.0, 0.0, 1.0, 1.0, 1.0, 0.0), 1.0)
    # 1. pebble: Soft wider cushion
    add("pebble", "Pebble", superellipse_pts(110.0, 92.0, 2.6, 96), (0.0, 0.0, 0.96, 0.88, 1.0, 0.0), 1.0)
    # 2. bean: Tall soft vertical lozenge
    add("bean", "Bean", superellipse_pts(86.0, 108.0, 2.5, 96), (0.0, 0.0, 0.76, 0.92, 0.88, 0.0), 1.0)
    # 3. egg: Gently tapered ovoid
    egg_pts = []
    for i in range(96):
        a = 2.0 * math.pi * i / 96
        sa = math.sin(a)
        rx = 94.0 * (1.0 + 0.10 * sa)
        egg_pts.append((CX + rx * math.cos(a), CY + 108.0 * sa))
    add("egg", "Egg", egg_pts, (0.0, 4.0, 0.80, 0.95, 0.92, 0.0), 1.0)
    # 4. squircle: Crisp superellipse
    add("squircle", "Squircle", superellipse_pts(108.0, 108.0, 4.4, 96), (0.0, 0.0, 1.0, 1.0, 1.0, 0.0), 0.55)
    # 5. tablet: Horizontal pill
    add("tablet", "Tablet", superellipse_pts(112.0, 74.0, 3.6, 96), (0.0, 0.0, 0.94, 0.68, 0.84, 0.0), 0.40)
    # 6. capsule: Vertical pill
    add("capsule", "Capsule", superellipse_pts(74.0, 112.0, 3.6, 96), (0.0, 0.0, 0.66, 0.92, 0.82, 0.0), 1.0)
    # 7. cylinder: Tall rounded display block
    add("cylinder", "Cylinder", superellipse_pts(96.0, 108.0, 5.2, 96), (0.0, 0.0, 0.86, 0.96, 0.96, 0.0), 0.45)
    # 8. hex: Soft rounded hexagon
    add("hex", "Hex", rounded_polygon_pts(6, 110.0, 0.20, 30.0), (0.0, 0.0, 0.90, 0.90, 0.98, 0.0), 1.0)
    # 9. gem: Soft rounded diamond
    add("gem", "Gem", superellipse_pts(110.0, 110.0, 1.55, 96), (0.0, 0.0, 0.88, 0.88, 0.96, 0.0), 1.0)
    # 10. crystal: Tall faceted octagon
    add("crystal", "Crystal", rounded_polygon_pts(8, 106.0, 0.16, 22.5), (0.0, 0.0, 0.76, 0.90, 0.88, 0.0), 1.0)
    # 11. wedge: Soft rounded triangle
    add("wedge", "Wedge", rounded_polygon_pts(3, 114.0, 0.24, -90.0, 24), (0.0, 18.0, 0.72, 0.72, 0.80, 0.0), 0.25)
    # 12. shield: Rounded heraldic badge
    shield_pts = []
    for i in range(96):
        a = 2.0 * math.pi * i / 96
        ca, sa = math.cos(a), math.sin(a)
        if sa < 0:
            x = CX + 98.0 * math.copysign(abs(ca) ** 0.55, ca)
            y = CY + 104.0 * math.copysign(abs(sa) ** 0.75, sa)
        else:
            taper = 1.0 - 0.30 * (sa ** 1.6)
            x = CX + 98.0 * taper * ca
            y = CY + 110.0 * sa
        shield_pts.append((x, y))
    add("shield", "Shield", shield_pts, (0.0, -4.0, 0.80, 0.92, 0.92, 0.0), 1.0)
    # 13. dome: Arch-top half-capsule
    dome_pts = []
    for i in range(96):
        a = 2.0 * math.pi * i / 96
        ca, sa = math.cos(a), math.sin(a)
        if sa < 0:
            x = CX + 108.0 * ca
            y = CY + 12.0 + 96.0 * sa
        else:
            x = CX + 108.0 * math.copysign(abs(ca) ** 0.4, ca)
            y = CY + 12.0 + 68.0 * math.copysign(abs(sa) ** 0.35, sa)
        dome_pts.append((x, y))
    add("dome", "Dome", dome_pts, (0.0, 4.0, 0.86, 0.70, 0.84, 0.0), 0.18)
    # 14. arch: Tall doorway arch
    arch_pts = []
    for i in range(96):
        a = 2.0 * math.pi * i / 96
        ca, sa = math.cos(a), math.sin(a)
        if sa < 0:
            x = CX + 82.0 * ca
            y = CY + 108.0 * sa
        else:
            x = CX + 82.0 * math.copysign(abs(ca) ** 0.35, ca)
            y = CY + 108.0 * math.copysign(abs(sa) ** 0.35, sa)
        arch_pts.append((x, y))
    add("arch", "Arch", arch_pts, (0.0, 0.0, 0.70, 0.95, 0.86, 0.0), 0.18)
    # 15. cloud: 5-lobe analytical cloud contour
    cloud_pts = []
    for i in range(96):
        a = 2.0 * math.pi * i / 96
        r = 90.0 + 14.0 * math.cos(5.0 * a - 0.3) + 6.0 * math.cos(2.0 * a)
        cloud_pts.append((CX + r * 1.06 * math.cos(a), CY + r * 0.86 * math.sin(a)))
    add("cloud", "Cloud", cloud_pts, (0.0, 2.0, 0.80, 0.72, 0.82, 0.0), 1.0)
    # 16. teardrop: Analytical water drop
    drop_pts = []
    for i in range(96):
        a = 2.0 * math.pi * i / 96
        # Classic smooth teardrop pointing upward
        t = a - math.pi / 2.0
        x = CX + 88.0 * math.sin(t) * (0.55 + 0.45 * (1.0 - math.cos(t)) * 0.5)
        y = CY + 14.0 - 98.0 * math.cos(t)
        drop_pts.append((x, y))
    add("teardrop", "Teardrop", drop_pts, (0.0, 18.0, 0.76, 0.78, 0.86, 0.0), 1.0)
    # 17. leaf: Analytical symmetrical leaf
    leaf_pts = []
    for i in range(96):
        a = 2.0 * math.pi * i / 96
        ca, sa = math.cos(a), math.sin(a)
        x = CX + 88.0 * math.copysign(abs(ca) ** 1.15, ca)
        y = CY + 108.0 * math.copysign(abs(sa) ** 0.85, sa)
        leaf_pts.append((x, y))
    add("leaf", "Leaf", leaf_pts, (0.0, 0.0, 0.74, 0.90, 0.88, 0.0), 1.0)
    return shapes


def sample_closed_eye_superellipse(cx: float, cy: float, rx: float, ry: float, p: float = 2.4,
                                   rot_deg: float = 0.0, top_clip: float = 1.0, bot_clip: float = 1.0,
                                   top_slope: float = 0.0) -> list[tuple[float, float]]:
    rot = math.radians(rot_deg)
    cr, sr = math.cos(rot), math.sin(rot)
    pts: list[tuple[float, float]] = []
    for i in range(N_EYE_PTS):
        a = 2.0 * math.pi * i / N_EYE_PTS
        ca, sa = math.cos(a), math.sin(a)
        lx = rx * math.copysign(abs(ca) ** (2.0 / p), ca)
        ly = ry * math.copysign(abs(sa) ** (2.0 / p), sa)
        if ly < 0:
            ly = max(ly, -ry * top_clip + top_slope * lx)
        else:
            ly = min(ly, ry * bot_clip)
        gx = cx + lx * cr - ly * sr
        gy = cy + lx * sr + ly * cr
        pts.append((round(gx, 2), round(gy, 2)))
    return pts


def sample_arch_eye(cx: float, cy: float, rx: float, arch_h: float, thickness: float,
                    upward: bool = True) -> list[tuple[float, float]]:
    """Smooth closed crescent/smile/sleep arch with exactly 48 CCW points starting at right tip."""
    sign = -1.0 if upward else 1.0
    half = N_EYE_PTS // 2  # 24 upper-arc + 24 lower-arc points
    pts: list[tuple[float, float]] = []
    # Outer ridge from right (+rx) to left (-rx)
    for i in range(half):
        t = i / (half - 1)
        u = 1.0 - 2.0 * t  # +1 -> -1
        x = cx + rx * u
        bend = math.cos(u * math.pi * 0.5)
        y = cy + sign * (arch_h * bend + thickness * 0.5 * (0.45 + 0.55 * bend))
        pts.append((round(x, 2), round(y, 2)))
    # Inner ridge from left (-rx) back to right (+rx)
    for i in range(half):
        t = i / (half - 1)
        u = -1.0 + 2.0 * t  # -1 -> +1
        x = cx + rx * u
        bend = math.cos(u * math.pi * 0.5)
        y = cy + sign * (arch_h * bend - thickness * 0.5 * (0.45 + 0.55 * bend))
        pts.append((round(x, 2), round(y, 2)))
    return pts


def build_eyes() -> list[tuple[list[tuple[float, float]], list[tuple[float, float]]]]:
    """Build 25 distinct symmetric front-facing procedural eye pairs mapped to engine playlists."""
    lx, rx_c, ey = 79.0, 149.54, 108.0

    def sym(fn):
        return (fn(lx, ey, -1), fn(rx_c, ey, 1))

    eyes: list[tuple[list[tuple[float, float]], list[tuple[float, float]]]] = [
        # 0: Idle neutral friendly vertical pill
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y, 16.5, 23.0, 2.8)),
        # 1: Attentive listening oval
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y - 1.5, 17.5, 25.5, 2.5)),
        # 2: Happy upward smiling arch (^ ^)
        sym(lambda x, y, s: sample_arch_eye(x, y + 4.0, 21.0, 15.0, 9.5, upward=True)),
        # 3: Surprised / alert wide round circle
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y, 22.0, 23.5, 2.1)),
        # 4: Sad / droopy outward-sloping soft oval
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y + 3.0, 17.5, 19.0, 2.4, top_clip=0.72, top_slope=-0.38 * s)),
        # 5: Curious / suspicious asymmetric pair
        (sample_closed_eye_superellipse(lx, ey + 1.0, 18.0, 13.0, 2.8),
         sample_closed_eye_superellipse(rx_c, ey - 1.0, 18.5, 22.5, 2.5)),
        # 6: Calm soft rounded rect
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y, 18.0, 19.5, 3.6)),
        # 7: Angry / determined inward-slanted brow eye
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y + 1.0, 18.5, 21.0, 2.8, top_clip=0.68, top_slope=0.48 * s)),
        # 8: Relaxed gentle wide pill (Idle secondary)
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y + 0.5, 17.5, 20.5, 2.6)),
        # 9: Focused scanning lens
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y, 19.5, 17.5, 3.2)),
        # 10: Eager tall listening pill
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y - 2.0, 16.5, 27.0, 2.8)),
        # 11: Joyful plump crescent smile
        sym(lambda x, y, s: sample_arch_eye(x, y + 3.0, 22.0, 13.0, 11.5, upward=True)),
        # 12: Searching compact oval
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y, 16.0, 16.0, 2.4)),
        # 13: Sleeping closed gentle downward curve (u u)
        sym(lambda x, y, s: sample_arch_eye(x, y + 2.0, 21.5, 10.5, 7.5, upward=False)),
        # 14: Thinking / squint narrow horizontal capsule
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y + 1.0, 20.5, 10.5, 3.4)),
        # 15: Scanning horizontal bar-pill
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y, 20.0, 14.5, 3.8)),
        # 16: Firm / skeptical flat-top eye
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y + 1.0, 18.5, 20.0, 2.8, top_clip=0.45)),
        # 17: Laughing bold happy arch
        sym(lambda x, y, s: sample_arch_eye(x, y + 5.0, 23.0, 17.0, 10.0, upward=True)),
        # 18: Keen diamond-softened eye
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y, 19.5, 21.5, 1.65)),
        # 19: Bright listening / greeting oval
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y - 1.0, 18.5, 24.5, 2.4)),
        # 20: Reading / looking-down flat-bottom eye
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y + 2.0, 18.0, 18.5, 2.8, bot_clip=0.55)),
        # 21: Excited / startled extra-large bright eye
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y - 1.0, 23.0, 25.5, 2.3)),
        # 22: Drowsy heavy-lidded thin slit
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y + 3.0, 21.5, 6.5, 3.6)),
        # 23: Suspicious half-lidded tilted slit
        sym(lambda x, y, s: sample_closed_eye_superellipse(x, y + 2.0, 20.5, 11.5, 3.2, top_clip=0.35, top_slope=0.22 * s)),
        # 24: Shy gentle inward-tilted petite oval
        sym(lambda x, y, s: sample_closed_eye_superellipse(x - 2.0 * s, y + 3.0, 14.0, 19.0, 2.4, rot_deg=-8.0 * s)),
    ]
    assert len(eyes) == 25
    return eyes


def mulberry32_seq(seed: int, count: int) -> list[float]:
    a = seed & 0xFFFFFFFF
    out: list[float] = []
    for _ in range(count):
        a = (a + 0x6D2B79F5) & 0xFFFFFFFF
        t = ((a ^ (a >> 15)) * (1 | a)) & 0xFFFFFFFF
        t = (t + (((t ^ (t >> 7)) * (61 | t)) & 0xFFFFFFFF)) ^ t
        t &= 0xFFFFFFFF
        out.append(((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0)
    return out


def spring_samples_spin_to_one(n: int = 20) -> list[tuple[float, float, float]]:
    x, v, t = 0.0, 0.0, 1.0
    dt = 1.0 / 120.0
    stiff, damp = 5.0, 0.9
    out = []
    for _ in range(n):
        a = stiff * stiff * (t - x) - 2.0 * damp * stiff * v
        v += a * dt
        x += v * dt
        out.append((x, v, t))
    return out


def main() -> None:
    shapes = build_shapes()
    eyes = build_eyes()
    m1 = mulberry32_seq(1, 16)
    m7 = mulberry32_seq(7, 16)
    sp = spring_samples_spin_to_one(20)

    out_path = Path(__file__).resolve().parent.parent / "upstream" / "generated" / "geometry_data.hpp"
    lines: list[str] = [
        "// Original procedural mascot geometry generated by tools/generate_original_geometry.py.",
        "// Copyright 2026 MagicSpirit007 — Licensed under Apache-2.0.",
        "// Replace this file (or edit the generator) to customize your own character silhouettes & eyes.",
        "#pragma once",
        "",
        "#include <array>",
        "#include <cstddef>",
        "#include <cstdint>",
        "",
        "namespace expression {",
        "namespace generated {",
        "",
        'inline constexpr const char* kSourceSha256 = "rlcd-deck-original-procedural-v1";',
        f"inline constexpr int kEyeCount = {len(eyes)};",
        "inline constexpr int kEyeSides = 2;",
        f"inline constexpr int kEyePoints = {N_EYE_PTS};",
        f"inline constexpr int kShapeCount = {len(shapes)};",
        "inline constexpr int kColorCount = 11;",
        "inline constexpr int kSolidCount = 3;",
        f"inline constexpr double kRe = {R};",
        "inline constexpr double kG9e = 21.0;",
        "inline constexpr double kVJt = 5.0;",
        "inline constexpr double kViewMinX = -15.0;",
        "inline constexpr double kViewMinY = -15.0;",
        "inline constexpr double kViewWidth = 259.0;",
        "inline constexpr double kViewHeight = 259.0;",
        "",
        "inline constexpr std::array<const char*, kShapeCount> kShapeNames = {",
    ]
    for s in shapes:
        lines.append(f'    "{s["name"]}",')
    lines += [
        "};",
        "",
        "inline constexpr std::array<const char*, kColorCount> kColorNames = {",
        '    "black", "brown", "red", "orange", "yellow", "green", "cyan", "blue", "violet", "magenta", "gray",',
        "};",
        "",
        "struct PaletteColor {",
        "    const char* light;",
        "    const char* dark;",
        "};",
        "inline constexpr std::array<PaletteColor, kColorCount> kPalette = {",
        '    PaletteColor{"#000000", "#FFFFFF"},',
        '    PaletteColor{"#A27952", "#855C36"},',
        '    PaletteColor{"#FF3E51", "#E02135"},',
        '    PaletteColor{"#FF781C", "#FF6700"},',
        '    PaletteColor{"#FFAF38", "#FF9800"},',
        '    PaletteColor{"#00C972", "#009957"},',
        '    PaletteColor{"#1CC3B0", "#00A592"},',
        '    PaletteColor{"#2A92FE", "#0E74E0"},',
        '    PaletteColor{"#A97EFE", "#804EE0"},',
        '    PaletteColor{"#FF5EB1", "#E02A88"},',
        '    PaletteColor{"#959595", "#777777"},',
        "};",
        "",
        "struct FaceGeom {",
        "    double x;",
        "    double y;",
        "    double sx;",
        "    double sy;",
        "    double eye;",
        "    double left_dx;",
        "};",
        "struct ShapeGeom {",
        "    const char* name;",
        "    const char* label;",
        "    const char* path;",
        "    FaceGeom face;",
        "    double radius;",
        "    double tilt_scale;",
        "    double top;",
        "    double bottom;",
        "};",
        "inline constexpr std::array<ShapeGeom, kShapeCount> kShapes = {",
    ]
    for s in shapes:
        fx, fy, fsx, fsy, feye, fldx = s["face"]
        lines += [
            "    ShapeGeom{",
            f'        "{s["name"]}",',
            f'        "{s["label"]}",',
            f'        "{s["path"]}",',
            f"        FaceGeom{{{fx}, {fy}, {fsx}, {fsy}, {feye}, {fldx}}},",
            f'        {s["radius"]}, {s["tilt"]}, {s["top"]}, {s["bottom"]}',
            "    },",
        ]
    lines += [
        "};",
        "",
        "inline constexpr double kEyes[kEyeCount][kEyeSides][kEyePoints][2] = {",
    ]
    for eye_pair in eyes:
        lines.append("    {")
        for side_pts in eye_pair:
            lines.append("        {")
            for x, y in side_pts:
                lines.append(f"            {{{x}, {y}}},")
            lines.append("        },")
        lines.append("    },")
    lines += [
        "};",
        "",
        "struct SolidSample {",
        "    double x;",
        "    double y;",
        "    double z;",
        "    double rad;",
        "};",
        "inline constexpr SolidSample kSolid_bean[] = {",
        "    {0.0, -76.0, 0.0, 48.0}, {0.0, -48.0, 0.0, 70.0}, {0.0, -16.0, 0.0, 82.0},",
        "    {0.0,  16.0, 0.0, 82.0}, {0.0,  48.0, 0.0, 70.0}, {0.0,  76.0, 0.0, 48.0},",
        "};",
        "inline constexpr int kSolid_bean_count = 6;",
        "inline constexpr SolidSample kSolid_tablet[] = {",
        "    {-40.0, 0.0, 0.0, 72.0}, {-20.0, 0.0, 0.0, 72.0}, {0.0, 0.0, 0.0, 72.0},",
        "    { 20.0, 0.0, 0.0, 72.0}, { 40.0, 0.0, 0.0, 72.0},",
        "};",
        "inline constexpr int kSolid_tablet_count = 5;",
        "inline constexpr SolidSample kSolid_cloud[] = {",
        "    {-58.0, 22.0, 8.0, 54.0}, {58.0, 22.0, -10.0, 54.0}, {0.0, 28.0, 18.0, 62.0},",
        "    {-24.0, -24.0, -16.0, 58.0}, {32.0, -22.0, 12.0, 54.0},",
        "};",
        "inline constexpr int kSolid_cloud_count = 5;",
        "",
        "struct SolidRef {",
        "    const char* name;",
        "    const SolidSample* samples;",
        "    int count;",
        "};",
        "inline constexpr SolidRef kSolids[kSolidCount] = {",
        '    {"bean", kSolid_bean, kSolid_bean_count},',
        '    {"tablet", kSolid_tablet, kSolid_tablet_count},',
        '    {"cloud", kSolid_cloud, kSolid_cloud_count},',
        "};",
        "",
        f'inline constexpr const char* kBlobPath = "{shapes[0]["path"]}";',
        'inline constexpr const char* kStarPath = "M0 -1L0.25 -0.34L0.95 -0.31L0.40 0.13L0.59 0.81L0 0.42L-0.59 0.81L-0.40 0.13L-0.95 -0.31L-0.25 -0.34Z";',
        'inline constexpr const char* kStarColor = "#f4c34e";',
        "",
        "inline constexpr double kMulberry32Seed1[16] = {",
        "    " + ", ".join(repr(v) for v in m1),
        "};",
        "inline constexpr double kMulberry32Seed7[16] = {",
        "    " + ", ".join(repr(v) for v in m7),
        "};",
        "",
        "struct SpringSample {",
        "    double x;",
        "    double v;",
        "    double t;",
        "};",
        "inline constexpr SpringSample kSpringGoldSpinToOne[20] = {",
    ]
    for sx, sv, st in sp:
        lines.append(f"    {{{sx!r}, {sv!r}, {st!r}}},")
    lines += [
        "};",
        "",
        "} // namespace generated",
        "} // namespace expression",
        "",
    ]
    out_path.write_text("\n".join(lines), encoding="utf-8")
    print(f"Generated original geometry header: {out_path} ({len(lines)} lines)")


if __name__ == "__main__":
    main()
