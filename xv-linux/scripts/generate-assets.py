#!/usr/bin/env python3
"""Generate XV Linux artwork with the Python standard library only.

Writes:
  * 1920x1080 wallpaper (and a 640x480 Syslinux splash) into the live tree
  * Openbox title-bar button PNGs for the XV theme

The PNG writer is intentionally tiny (filter 0 + zlib), so the assets are
fully reproducible on any machine with python3 -- no Pillow needed.
"""
from __future__ import annotations

import math
import random
import struct
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INCLUDES = ROOT / "config" / "includes.chroot"

# ---------------------------------------------------------------- PNG writer

def write_png(path: Path, w: int, h: int, rgba: bytes | bytearray) -> None:
    """rgba: raw RGBA bytes, row-major, no padding."""
    def chunk(kind: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(kind + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", crc)

    raw = bytearray()
    stride = w * 4
    for y in range(h):
        raw.append(0)  # filter type None
        raw.extend(rgba[y * stride:(y + 1) * stride])
    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(png)


def lerp(a: float, b: float, t: float) -> float:
    return a + (b - a) * t


def lerp_rgb(c1, c2, t):
    return (lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t))


# Sky gradient stops: (y fraction, RGB)
SKY = [
    (0.00, (6, 14, 29)),
    (0.35, (13, 37, 66)),
    (0.62, (23, 79, 104)),
    (0.78, (64, 110, 116)),
    (0.90, (196, 132, 79)),
    (1.00, (232, 163, 96)),
]


def sky_color(y_frac: float):
    for i in range(len(SKY) - 1):
        y0, c0 = SKY[i]
        y1, c1 = SKY[i + 1]
        if y0 <= y_frac <= y1:
            return lerp_rgb(c0, c1, (y_frac - y0) / max(y1 - y0, 1e-9))
    return SKY[-1][1]


def ridge(rng: random.Random, w: int, base: float, amp: float, seed_walk: float):
    """Smooth pseudo-ridge line (y per column) via summed sines + jitter."""
    p1, p2, p3 = (rng.uniform(0, 6.28) for _ in range(3))
    vals = []
    smooth = 0.0
    for x in range(w):
        smooth = smooth * 0.985 + rng.uniform(-seed_walk, seed_walk) * 0.015
        y = (base
             + math.sin(x / (w * 0.11) + p1) * amp * 0.55
             + math.sin(x / (w * 0.031) + p2) * amp * 0.30
             + math.sin(x / (w * 0.008) + p3) * amp * 0.15
             + smooth)
        vals.append(y)
    return vals


def make_wallpaper(w: int, h: int, seed: int = 510128) -> bytearray:
    rng = random.Random(seed)
    far = ridge(rng, w, h * 0.60, h * 0.055, h * 0.010)
    mid = ridge(rng, w, h * 0.70, h * 0.065, h * 0.012)
    near = ridge(rng, w, h * 0.815, h * 0.050, h * 0.014)
    # Left foreground hill sweeping down to the right (Volga bank feel)
    fore = [h * 0.97 - (x / w) * h * 0.10
            + math.sin(x / (w * 0.14) + 1.7) * h * 0.012 for x in range(w)]

    far_c = (24, 48, 74)
    mid_c = (15, 32, 54)
    near_c = (8, 19, 35)
    fore_c = (5, 12, 24)
    sun_x, sun_y, sun_r = int(w * 0.715), int(h * 0.665), int(min(w, h) * 0.085)

    stars = {}
    for _ in range(w * h // 2600):
        sx, sy = rng.randrange(w), rng.randrange(int(h * 0.52))
        stars[(sx, sy)] = rng.uniform(0.35, 1.0)

    buf = bytearray(w * h * 4)
    for y in range(h):
        sky = sky_color(y / h)
        horizon_glow = max(0.0, 1.0 - abs(y / h - 0.82) * 6.0)
        row_base = y * w * 4
        for x in range(w):
            r, g, b = sky
            # Aurora ribbon high in the sky
            if y < h * 0.42:
                centre = h * (0.16 + 0.055 * math.sin(x / (w * 0.16) + 1.2)
                              + 0.020 * math.sin(x / (w * 0.045)))
                dy = y - centre
                if -h * 0.09 < dy < h * 0.09:
                    band = math.exp(-((dy / (h * 0.032)) ** 2))
                    curtains = 0.80 + 0.20 * math.sin(x / (w * 0.035) + y * 0.004)
                    a = band * curtains * 0.32
                    if a > 0.01:
                        r = lerp(r, 44, a)
                        g = lerp(g, 212, a)
                        b = lerp(b, 170, a)
            # Warm horizon glow
            if horizon_glow > 0:
                r = lerp(r, 232, horizon_glow * 0.22)
                g = lerp(g, 145, horizon_glow * 0.18)
                b = lerp(b, 84, horizon_glow * 0.10)
            # Mountain / hill layers, far -> near
            if y > far[x]:
                t = min(1.0, (y - far[x]) / (h * 0.12))
                r, g, b = lerp_rgb((r, g, b), far_c, 0.35 + 0.65 * t)
            if y > mid[x]:
                t = min(1.0, (y - mid[x]) / (h * 0.10))
                r, g, b = lerp_rgb((r, g, b), mid_c, 0.45 + 0.55 * t)
            if y > near[x]:
                t = min(1.0, (y - near[x]) / (h * 0.09))
                r, g, b = lerp_rgb((r, g, b), near_c, 0.55 + 0.45 * t)
            if y > fore[x]:
                r, g, b = fore_c
            i = row_base + x * 4
            buf[i] = int(max(0, min(255, r)))
            buf[i + 1] = int(max(0, min(255, g)))
            buf[i + 2] = int(max(0, min(255, b)))
            buf[i + 3] = 255

    # Sun with glow (bounding-box pass)
    glow_r = int(sun_r * 3.2)
    for yy in range(max(0, sun_y - glow_r), min(h, sun_y + glow_r)):
        for xx in range(max(0, sun_x - glow_r), min(w, sun_x + glow_r)):
            dx, dy = xx - sun_x, yy - sun_y
            d2 = dx * dx + dy * dy
            i = (yy * w + xx) * 4
            if d2 <= sun_r * sun_r:
                t = math.sqrt(d2) / sun_r
                buf[i], buf[i + 1], buf[i + 2] = (
                    int(lerp(255, 244, t)), int(lerp(196, 158, t)), int(lerp(102, 84, t)))
            elif d2 <= glow_r * glow_r:
                a = (1.0 - math.sqrt(d2) / glow_r) * 0.45
                buf[i] = int(lerp(buf[i], 250, a))
                buf[i + 1] = int(lerp(buf[i + 1], 180, a))
                buf[i + 2] = int(lerp(buf[i + 2], 105, a))

    # Sun reflection sparkle on the near water band
    for yy in range(int(h * 0.875), h):
        sparkle_row = math.sin(yy * 0.9) * 0.5 + 0.5
        for xx in range(max(0, sun_x - sun_r * 2), min(w, sun_x + int(sun_r * 2.4))):
            d = abs(xx - sun_x - math.sin(yy * 0.35) * sun_r * 0.5)
            if d < sun_r and (int(xx * 0.7 + yy * 1.7) % 13) < 5:
                a = (1.0 - d / sun_r) * sparkle_row * 0.55
                i = (yy * w + xx) * 4
                buf[i] = int(lerp(buf[i], 248, a))
                buf[i + 1] = int(lerp(buf[i + 1], 178, a))
                buf[i + 2] = int(lerp(buf[i + 2], 100, a))

    # Stars
    for (sx, sy), bright in stars.items():
        i = (sy * w + sx) * 4
        fade = 1.0 - sy / (h * 0.52)
        a = bright * fade
        buf[i] = int(lerp(buf[i], 230, a))
        buf[i + 1] = int(lerp(buf[i + 1], 240, a))
        buf[i + 2] = int(lerp(buf[i + 2], 255, a))
    return buf


# ------------------------------------------------------- Openbox buttons

SS = 4  # supersampling factor


def draw_button(kind: str, color) -> bytes:
    size = 28
    big = size * SS
    cr, cg, cb = color
    px = [(0, 0, 0, 0)] * (big * big)

    def setp(x, y):
        if 0 <= x < big and 0 <= y < big:
            px[y * big + x] = (cr, cg, cb, 255)

    def hline(y, x0, x1, t=3):
        for yy in range(-t, t + 1):
            for xx in range(x0, x1 + 1):
                setp(xx, y + yy)

    def vline(x, y0, y1, t=3):
        for xx in range(-t, t + 1):
            for yy in range(y0, y1 + 1):
                setp(x + xx, yy)

    def diag(x0, y0, x1, y1, t=2):
        steps = max(abs(x1 - x0), abs(y1 - y0))
        for s in range(steps + 1):
            cx = round(lerp(x0, x1, s / steps))
            cy = round(lerp(y0, y1, s / steps))
            for yy in range(-t, t + 1):
                for xx in range(-t, t + 1):
                    setp(cx + xx, cy + yy)

    def rect(x0, y0, x1, y1, t=3):
        hline(y0, x0, x1, t); hline(y1, x0, x1, t)
        vline(x0, y0, y1, t); vline(x1, y0, y1, t)

    c = big // 2
    if kind == "close":
        diag(c - 26, c - 26, c + 26, c + 26)
        diag(c + 26, c - 26, c - 26, c + 26)
    elif kind == "iconify":
        hline(c + 20, c - 26, c + 26, 3)
    elif kind == "max":
        rect(c - 26, c - 26, c + 26, c + 26)
    elif kind == "max_toggled":
        rect(c - 26, c - 26, c + 26, c + 26)
        rect(c - 13, c - 13, c + 13, c + 13, 2)
    elif kind == "desk":
        rect(c - 20, c - 10, c + 26, c + 26)
        rect(c - 26, c - 26, c + 6, c + 14)
    elif kind == "desk_toggled":
        rect(c - 26, c - 26, c + 26, c + 26)
        hline(c, c - 26, c + 26, 2)
    elif kind == "shade":
        diag(c - 22, c - 14, c, c + 14)
        diag(c, c + 14, c + 22, c - 14)
    elif kind == "shade_toggled":
        diag(c - 22, c + 14, c, c - 14)
        diag(c, c - 14, c + 22, c + 14)

    # Downsample SSxSS -> size
    out = bytearray(size * size * 4)
    for y in range(size):
        for x in range(size):
            r = g = b = a = 0
            for yy in range(SS):
                for xx in range(SS):
                    pr, pg, pb, pa = px[(y * SS + yy) * big + (x * SS + xx)]
                    r += pr; g += pg; b += pb; a += pa
            n = SS * SS
            i = (y * size + x) * 4
            if a:
                out[i], out[i + 1], out[i + 2], out[i + 3] = r * n // a, g * n // a, b * n // a, a // n
    return bytes(out)


def main() -> None:
    wallpaper = INCLUDES / "usr/share/wallpapers/xv-volga.png"
    print("wallpaper 1920x1080 ...")
    write_png(wallpaper, 1920, 1080, make_wallpaper(1920, 1080))
    print(" ", wallpaper, wallpaper.stat().st_size, "bytes")

    splash = ROOT / "config/bootloaders/syslinux/splash.png"
    print("syslinux splash 640x480 ...")
    write_png(splash, 640, 480, make_wallpaper(640, 480, seed=128))
    print(" ", splash, splash.stat().st_size, "bytes")

    theme_dir = INCLUDES / "usr/share/themes/XV/openbox-3"
    variants = {
        "": (232, 244, 255),
        "_hover": (255, 196, 110),
        "_pressed": (45, 212, 191),
        "_toggled": (232, 244, 255),
        "_active": (232, 244, 255),
        "_inactive": (126, 143, 163),
    }
    kinds = ["close", "iconify", "max", "max_toggled",
             "desk", "desk_toggled", "shade", "shade_toggled"]
    for kind in kinds:
        for suffix, color in variants.items():
            write_png(theme_dir / f"{kind}{suffix}.png", 28, 28, draw_button(kind, color))
    print("openbox buttons:", len(kinds) * len(variants), "files in", theme_dir)


if __name__ == "__main__":
    main()
