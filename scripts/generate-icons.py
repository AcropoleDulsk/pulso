#!/usr/bin/env python3
"""Generate canonical PULSO SVG sources and desktop/tray/favicon raster icons."""

from __future__ import annotations

import argparse
import math
import struct
import subprocess
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from PIL import Image


def _import_pillow():
    """Import Pillow lazily so pure-SVG helpers work without raster dependencies."""
    try:
        from PIL import Image, ImageDraw
    except ModuleNotFoundError as exc:
        raise SystemExit(
            "Pillow (PIL) is required for raster icon generation. "
            "Install it with `pip install pillow` or `sudo apt-get install python3-pil`."
        ) from exc
    return Image, ImageDraw

# Single source of truth for palette, geometry, and layout proportions.
BG_HEX = "#111B21"
BG_RGB = (17, 27, 33)

ACCENT_HEX = "#00A884"
ACCENT_RGB = (0, 168, 132)

TRAY_TEMPLATE_RGB = (0, 0, 0)

PULSE_POINTS: tuple[tuple[float, float], ...] = (
    (4.0, 26.0),
    (13.0, 26.0),
    (17.0, 31.0),
    (23.0, 19.0),
    (28.0, 33.0),
    (34.0, 8.0),
    (40.0, 40.0),
    (46.0, 16.0),
    (51.0, 26.0),
    (60.0, 26.0),
)


def _format_svg_coord(value: float) -> str:
    """Format whole-number coordinates without trailing decimals."""
    return str(int(value)) if float(value).is_integer() else f"{value:g}"


def build_pulse_svg_path(points: tuple[tuple[float, float], ...] | list[tuple[float, float]]) -> str:
    """Build an SVG M/H/L path string from polyline coordinates."""
    if not points:
        return ""
    x0, y0 = points[0]
    parts = [f"M{_format_svg_coord(x0)} {_format_svg_coord(y0)}"]
    prev_y = y0
    for x, y in points[1:]:
        if y == prev_y:
            parts.append(f"H{_format_svg_coord(x)}")
        else:
            parts.append(f"L{_format_svg_coord(x)} {_format_svg_coord(y)}")
        prev_y = y
    return "".join(parts)


CANONICAL_PULSE_PATH = build_pulse_svg_path(PULSE_POINTS)

# Optical center of pulse path in 64x48 space (midpoint of [8, 40] is 24; baseline is 26).
PULSE_CENTER_X = 32.0
PULSE_OPTICAL_CENTER_Y = 24.5
PULSE_X_SPAN = 56.0  # 60 - 4

# Continuous superellipse squircle (|x|^5 + |y|^5 = h^5 => ~22.37% corner curvature).
SQUIRCLE_EXPONENT = 5.0
SQUIRCLE_DIAG = 2.0 ** (-1.0 / SQUIRCLE_EXPONENT)
SQUIRCLE_BEZIER_A = 0.48
SQUIRCLE_BEZIER_B = 0.20

# Cross-platform & favicon layout ratios (in 64-unit reference canvas).
APP_SQUIRCLE_FILL_RATIO = 0.90  # ~5% outer margin per side
APP_PULSE_SCALE = 0.80
APP_STROKE_WIDTH_64 = 5.4

# macOS Dock icon layout ratios (~80.5% squircle => ~100px safe margin on 1024x1024).
MACOS_SQUIRCLE_FILL_RATIO = 824.0 / 1024.0

# Tray layout (44x44 Retina @2x, ~84% visual width span, reinforced stroke).
TRAY_SIZE = 44
TRAY_SPAN_RATIO = 0.84
TRAY_STROKE_WIDTH_64 = 6.2

ICO_SIZES: tuple[int, ...] = (16, 24, 32, 48, 64, 128, 256)

ICONSET_SPECS: tuple[tuple[str, int, bytes], ...] = (
    ("icon_16x16.png", 16, b"icp4"),
    ("icon_16x16@2x.png", 32, b"ic11"),
    ("icon_32x32.png", 32, b"icp5"),
    ("icon_32x32@2x.png", 64, b"ic12"),
    ("icon_128x128.png", 128, b"ic07"),
    ("icon_128x128@2x.png", 256, b"ic13"),
    ("icon_256x256.png", 256, b"ic08"),
    ("icon_256x256@2x.png", 512, b"ic14"),
    ("icon_512x512.png", 512, b"ic09"),
    ("icon_512x512@2x.png", 1024, b"ic10"),
)


def squircle_bezier_segments(cx: float, cy: float, size: float) -> list[tuple[tuple[float, float], ...]]:
    """Return the 8 cubic Bezier segments (p0, c1, c2, p3) defining the squircle."""
    h = size / 2.0
    d = SQUIRCLE_DIAG * h
    a = SQUIRCLE_BEZIER_A * h
    b = SQUIRCLE_BEZIER_B * h / math.sqrt(2.0)

    def pt(dx: float, dy: float) -> tuple[float, float]:
        return (cx + dx, cy + dy)

    raw_segments = [
        ((0.0, -h), (a, -h), (d - b, -d - b), (d, -d)),
        ((d, -d), (d + b, -d + b), (h, -a), (h, 0.0)),
        ((h, 0.0), (h, a), (d + b, d - b), (d, d)),
        ((d, d), (d - b, d + b), (a, h), (0.0, h)),
        ((0.0, h), (-a, h), (-d + b, d + b), (-d, d)),
        ((-d, d), (-d - b, d - b), (-h, a), (-h, 0.0)),
        ((-h, 0.0), (-h, -a), (-d - b, -d + b), (-d, -d)),
        ((-d, -d), (-d + b, -d - b), (-a, -h), (0.0, -h)),
    ]
    return [tuple(pt(x, y) for x, y in seg) for seg in raw_segments]


def squircle_svg_path(cx: float, cy: float, size: float) -> str:
    """Return an 8-segment cubic Bezier SVG path for a centered continuous squircle."""
    segments = squircle_bezier_segments(cx, cy, size)
    first = segments[0][0]
    parts = [f"M {first[0]:.3f} {first[1]:.3f}"]
    for _, c1, c2, p3 in segments:
        parts.append(f"C {c1[0]:.3f} {c1[1]:.3f} {c2[0]:.3f} {c2[1]:.3f} {p3[0]:.3f} {p3[1]:.3f}")
    parts.append("Z")
    return " ".join(parts)


def squircle_polygon_points(cx: float, cy: float, size: float, steps_per_segment: int = 32) -> list[tuple[float, float]]:
    """Sample the continuous squircle Bezier contour into polygon vertices."""
    pts: list[tuple[float, float]] = []
    for p0, c1, c2, p3 in squircle_bezier_segments(cx, cy, size):
        for i in range(steps_per_segment):
            t = i / steps_per_segment
            u = 1.0 - t
            x = (u**3) * p0[0] + 3 * (u**2) * t * c1[0] + 3 * u * (t**2) * c2[0] + (t**3) * p3[0]
            y = (u**3) * p0[1] + 3 * (u**2) * t * c1[1] + 3 * u * (t**2) * c2[1] + (t**3) * p3[1]
            pts.append((x, y))
    return pts


def build_canonical_svg() -> str:
    """Build the canonical flat vector SVG shared by assets/pulso-icon.svg and public/favicon.svg."""
    size = 64.0
    squircle_size = size * APP_SQUIRCLE_FILL_RATIO
    squircle_d = squircle_svg_path(size / 2.0, size / 2.0, squircle_size)
    tx = size / 2.0 - PULSE_CENTER_X * APP_PULSE_SCALE
    ty = size / 2.0 - PULSE_OPTICAL_CENTER_Y * APP_PULSE_SCALE

    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">\n'
        f'  <path d="{squircle_d}" fill="{BG_HEX}" />\n'
        f'  <g transform="translate({tx:.3f} {ty:.3f}) scale({APP_PULSE_SCALE:.3f})">\n'
        "    <path\n"
        f'      d="{CANONICAL_PULSE_PATH}"\n'
        '      fill="none"\n'
        f'      stroke="{ACCENT_HEX}"\n'
        f'      stroke-width="{APP_STROKE_WIDTH_64}"\n'
        '      stroke-linecap="round"\n'
        '      stroke-linejoin="round"\n'
        "    />\n"
        "  </g>\n"
        "</svg>\n"
    )


def supersample_factor(size: int) -> int:
    """Use 8x supersampling for <=64px icons and 4x for >=128px icons."""
    return 8 if size <= 64 else 4


def solid_rgba(size: int, rgb: tuple[int, int, int], alpha: Image.Image) -> Image.Image:
    """Create an RGBA image with uniform RGB channels and the supplied 8-bit alpha mask."""
    Image, _ = _import_pillow()
    r = Image.new("L", (size, size), rgb[0])
    g = Image.new("L", (size, size), rgb[1])
    b = Image.new("L", (size, size), rgb[2])
    return Image.merge("RGBA", (r, g, b, alpha))


def render_pulse_mask(
    size: int,
    pulse_scale_in_64: float,
    stroke_width_64: float,
) -> Image.Image:
    """
    Render the canonical pulse stroke into an 8-bit grayscale ('L') mask.

    Uses analytical rotated rectangles per segment plus filled vertex circles
    (exact Minkowski sum with a disk of radius stroke_width/2) on a supersampled
    mask, avoiding Pillow ImageDraw.line(joint='curve') artifacts on sharp peaks.
    """
    Image, ImageDraw = _import_pillow()
    ss = supersample_factor(size)
    hi = size * ss
    unit_scale = hi / 64.0

    canvas_center = hi / 2.0
    total_scale = pulse_scale_in_64 * unit_scale
    stroke_px = stroke_width_64 * total_scale
    radius = stroke_px / 2.0

    pts = [
        (
            canvas_center + (px - PULSE_CENTER_X) * total_scale,
            canvas_center + (py - PULSE_OPTICAL_CENTER_Y) * total_scale,
        )
        for px, py in PULSE_POINTS
    ]

    mask_hi = Image.new("L", (hi, hi), 0)
    draw = ImageDraw.Draw(mask_hi)

    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        dx = x1 - x0
        dy = y1 - y0
        length = math.hypot(dx, dy)
        if length == 0:
            continue
        nx = (-dy / length) * radius
        ny = (dx / length) * radius
        rect = [
            (x0 + nx, y0 + ny),
            (x1 + nx, y1 + ny),
            (x1 - nx, y1 - ny),
            (x0 - nx, y0 - ny),
        ]
        draw.polygon(rect, fill=255)

    for px, py in pts:
        draw.ellipse((px - radius, py - radius, px + radius, py + radius), fill=255)

    return mask_hi.resize((size, size), Image.Resampling.LANCZOS)


def render_squircle_mask(size: int, fill_ratio: float) -> Image.Image:
    """Render the continuous squircle into an 8-bit grayscale ('L') mask."""
    Image, ImageDraw = _import_pillow()
    ss = supersample_factor(size)
    hi = size * ss
    mask_hi = Image.new("L", (hi, hi), 0)
    draw = ImageDraw.Draw(mask_hi)
    poly = squircle_polygon_points(hi / 2.0, hi / 2.0, hi * fill_ratio)
    draw.polygon(poly, fill=255)
    return mask_hi.resize((size, size), Image.Resampling.LANCZOS)


def render_app_icon(size: int, squircle_fill_ratio: float) -> Image.Image:
    """Render an RGBA app icon with solid #111B21 squircle and #00A884 pulse."""
    Image, _ = _import_pillow()
    pulse_scale = APP_PULSE_SCALE * (squircle_fill_ratio / APP_SQUIRCLE_FILL_RATIO)
    squircle_alpha = render_squircle_mask(size, squircle_fill_ratio)
    pulse_alpha = render_pulse_mask(size, pulse_scale, APP_STROKE_WIDTH_64)

    base = solid_rgba(size, BG_RGB, squircle_alpha)
    stroke = solid_rgba(size, ACCENT_RGB, pulse_alpha)
    return Image.alpha_composite(base, stroke)


def render_tray_icon(rgb: tuple[int, int, int]) -> Image.Image:
    """Render a 44x44 RGBA tray icon with uniform RGB and zero color fringing."""
    # Scale so total visual width (56 + TRAY_STROKE_WIDTH_64) spans ~84% of 64 units.
    pulse_scale = (64.0 * TRAY_SPAN_RATIO) / (PULSE_X_SPAN + TRAY_STROKE_WIDTH_64)
    alpha = render_pulse_mask(TRAY_SIZE, pulse_scale, TRAY_STROKE_WIDTH_64)
    return solid_rgba(TRAY_SIZE, rgb, alpha)


def generate_icns(icons_dir: Path) -> None:
    """
    Generate Apple icon.icns from all 10 iconset PNGs up to 1024x1024.

    Uses /usr/bin/iconutil -c icns when permitted; if iconutil is unavailable or
    blocked (e.g. sandboxed XPC or non-macOS host), writes the equivalent Apple
    ICNS container directly from the same 10 PNGs.
    """
    icns_path = icons_dir / "icon.icns"
    with tempfile.TemporaryDirectory(prefix="pulso-iconset-") as tmp_dir:
        iconset_dir = Path(tmp_dir) / "pulso.iconset"
        iconset_dir.mkdir(parents=True, exist_ok=True)
        cache: dict[int, Image.Image] = {}
        for filename, size, _ in ICONSET_SPECS:
            if size not in cache:
                cache[size] = render_app_icon(size, MACOS_SQUIRCLE_FILL_RATIO)
            cache[size].save(iconset_dir / filename, format="PNG")

        iconutil = Path("/usr/bin/iconutil")
        if iconutil.exists():
            result = subprocess.run(
                [str(iconutil), "-c", "icns", str(iconset_dir), "-o", str(icns_path)],
                capture_output=True,
                text=True,
            )
            if result.returncode == 0:
                return

        chunks = bytearray()
        for filename, _, ostype in ICONSET_SPECS:
            png_bytes = (iconset_dir / filename).read_bytes()
            chunks += ostype + struct.pack(">I", 8 + len(png_bytes)) + png_bytes
        icns_path.write_bytes(b"icns" + struct.pack(">I", 8 + len(chunks)) + chunks)


def generate_ico(icons_dir: Path) -> None:
    """Generate multi-resolution Windows icon.ico containing 16..256px frames."""
    frames = [render_app_icon(size, APP_SQUIRCLE_FILL_RATIO) for size in ICO_SIZES]
    largest = frames[-1]
    others = frames[:-1]
    largest.save(
        icons_dir / "icon.ico",
        format="ICO",
        sizes=[(s, s) for s in ICO_SIZES],
        append_images=others,
    )


def generate_all(output_root: Path) -> None:
    """Generate canonical SVGs and all desktop, tray, and favicon assets under output_root."""
    svg_content = build_canonical_svg()
    for rel in ("assets/pulso-icon.svg", "public/favicon.svg"):
        target = output_root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(svg_content, encoding="utf-8")

    icons_dir = output_root / "src-tauri" / "icons"
    icons_dir.mkdir(parents=True, exist_ok=True)

    desktop_pngs: tuple[tuple[str, int], ...] = (
        ("32x32.png", 32),
        ("128x128.png", 128),
        ("128x128@2x.png", 256),
        ("icon.png", 512),
    )
    rendered_desktop: dict[int, Image.Image] = {}
    for filename, size in desktop_pngs:
        img = render_app_icon(size, APP_SQUIRCLE_FILL_RATIO)
        rendered_desktop[size] = img
        img.save(icons_dir / filename, format="PNG")

    rendered_desktop[32].save(
        output_root / "public" / "favicon-32x32.png",
        format="PNG",
    )

    render_tray_icon(TRAY_TEMPLATE_RGB).save(icons_dir / "tray-template.png", format="PNG")
    render_tray_icon(ACCENT_RGB).save(icons_dir / "tray-color.png", format="PNG")

    generate_ico(icons_dir)
    generate_icns(icons_dir)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Generate PULSO app, tray, and favicon icons.")
    parser.add_argument(
        "--output-root",
        type=Path,
        default=Path(__file__).resolve().parent.parent,
        help="Target root directory where assets/, public/, and src-tauri/icons/ are written.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    generate_all(args.output_root.resolve())


if __name__ == "__main__":
    main()
