#!/usr/bin/env python3
"""Generate synthetic, non-human test images for the TokenHub 3D spike.

Subject: a toy robot built from 7 coloured boxes (head, body, 2 arms, 2 legs,
antenna). Rendered with a tiny pure-python orthographic painter's renderer so
that multi-view images are geometrically consistent with each other.

Outputs (1024x1024 PNG, committed so they can be served over a public raw URL):
  assets/front.png      front view, neutral light studio background
  assets/front_bg.png   same front view, cluttered/colourful background
  assets/left.png       left view, neutral background
  assets/right.png      right view, neutral background
  assets/top.png        top view, neutral background
  assets/back.png       back view, neutral background
  out/10/inputs/        S0c extras (not committed): transparent-background PNG,
                        oversized 6000x4000 JPEG

Usage: python3 make-inputs.py [--size 1024]
"""

from __future__ import annotations

import argparse
import math
import os
import random
from typing import Iterable, List, Sequence, Tuple

from PIL import Image, ImageDraw, ImageFilter

Vec3 = Tuple[float, float, float]
Color = Tuple[int, int, int]

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.join(HERE, "assets")

# (xmin, xmax, ymin, ymax, zmin, zmax, colour, label)
BOXES: List[Tuple[float, float, float, float, float, float, Color, str]] = [
    (-0.14, 0.14, -0.12, 0.12, 0.60, 0.86, (232, 184, 76), "head"),
    (-0.03, 0.03, -0.03, 0.03, 0.86, 1.00, (222, 84, 78), "antenna"),
    (-0.18, 0.18, -0.14, 0.14, 0.30, 0.60, (74, 132, 222), "body"),
    (0.18, 0.28, -0.09, 0.09, 0.32, 0.58, (222, 92, 84), "arm_r"),
    (-0.28, -0.18, -0.09, 0.09, 0.32, 0.58, (222, 92, 84), "arm_l"),
    (0.02, 0.16, -0.11, 0.11, 0.00, 0.30, (92, 188, 122), "leg_r"),
    (-0.16, -0.02, -0.11, 0.11, 0.00, 0.30, (92, 188, 122), "leg_l"),
]

LIGHT = (-0.45, -0.72, 0.53)  # direction *towards* the light


def norm(v: Vec3) -> Vec3:
    m = math.sqrt(v[0] ** 2 + v[1] ** 2 + v[2] ** 2) or 1.0
    return (v[0] / m, v[1] / m, v[2] / m)


LIGHT_N = norm(LIGHT)


def box_faces(
    box: Tuple[float, float, float, float, float, float, Color, str]
) -> Iterable[Tuple[List[Vec3], Color]]:
    x0, x1, y0, y1, z0, z1, col, _ = box
    # slightly darker for the sides so that adjacent faces of the same colour
    # stay distinguishable in a flat render
    shade = lambda c, k: tuple(max(0, min(255, int(v * k))) for v in c)
    faces = [
        ([(x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)], col),  # top
        ([(x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0)], shade(col, 0.7)),  # bottom
        ([(x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1)], col),  # front (-y)
        ([(x0, y1, z0), (x1, y1, z0), (x1, y1, z1), (x0, y1, z1)], shade(col, 0.8)),  # back
        ([(x0, y0, z0), (x0, y1, z0), (x0, y1, z1), (x0, y0, z1)], shade(col, 0.9)),  # left
        ([(x1, y0, z0), (x1, y1, z0), (x1, y1, z1), (x1, y0, z1)], shade(col, 0.85)),  # right
    ]
    return faces


def face_normal(pts: Sequence[Vec3]) -> Vec3:
    a, b, c = pts[0], pts[1], pts[2]
    u = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
    v = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
    n = (u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0])
    return norm(n)


VIEWS = {
    # name: (view dir, screen-right, screen-up)
    "front": ((0.0, 1.0, 0.0), (1.0, 0.0, 0.0), (0.0, 0.0, 1.0)),
    "left": ((1.0, 0.0, 0.0), (0.0, -1.0, 0.0), (0.0, 0.0, 1.0)),
    "right": ((-1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0)),
    "top": ((0.0, 0.0, -1.0), (1.0, 0.0, 0.0), (0.0, 1.0, 0.0)),
    "back": ((0.0, -1.0, 0.0), (-1.0, 0.0, 0.0), (0.0, 0.0, 1.0)),
}


def dot(a: Vec3, b: Vec3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def render(view: str, size: int, margin: float = 0.72) -> Image.Image:
    view_dir, right, up = VIEWS[view]
    faces = [f for box in BOXES for f in box_faces(box)]

    # project all vertices to find extents (for centring + scaling)
    proj: List[List[Tuple[float, float]]] = []
    for pts, _ in faces:
        proj.append([(dot(p, right), dot(p, up)) for p in pts])
    us = [u for face in proj for u, _ in face]
    vs = [v for face in proj for _, v in face]
    cu, cv = (min(us) + max(us)) / 2, (min(vs) + max(vs)) / 2
    extent = max(max(us) - min(us), max(vs) - min(vs))

    scale = (size * margin) / extent
    half = size / 2

    def to_px(u: float, v: float) -> Tuple[float, float]:
        return (half + (u - cu) * scale, half - (v - cv) * scale)

    # painter's algorithm: draw far faces first
    order = sorted(
        range(len(faces)),
        key=lambda i: max(dot(p, view_dir) for p in faces[i][0]),
        reverse=True,
    )

    img = Image.new("RGB", (size, size), (242, 242, 245))
    draw = ImageDraw.Draw(img)
    for i in order:
        pts, col = faces[i]
        n = face_normal(pts)
        shade = 0.42 + 0.58 * max(0.0, dot(n, LIGHT_N))
        if dot(n, view_dir) > 0:  # back-facing
            shade *= 0.62
        c = tuple(max(0, min(255, int(v * shade))) for v in col)
        draw.polygon([to_px(*p) for p in proj[i]], fill=c)
        draw.line([to_px(*p) for p in proj[i]] + [to_px(*proj[i][0])],
                  fill=tuple(max(0, min(255, int(v * 0.82))) for v in c), width=2)
    return img


def cluttered_background(fg: Image.Image, size: int, seed: int = 7) -> Image.Image:
    """Return foreground composited on a busy, colour-clashing background."""
    rnd = random.Random(seed)
    bg = Image.new("RGB", (size, size), (30, 24, 48))
    d = ImageDraw.Draw(bg)
    # gradient-ish vertical bands
    for i in range(0, size, 8):
        t = i / size
        d.rectangle(
            [0, i, size, i + 8],
            fill=(int(40 + 90 * t), int(30 + 120 * (1 - t)), int(90 + 60 * t)),
        )
    # random clutter: circles + rectangles + fake text bars in loud colours
    palette = [(255, 214, 102), (255, 120, 90), (120, 220, 190), (240, 130, 200),
               (150, 190, 255), (250, 250, 250)]
    for _ in range(70):
        x, y = rnd.randint(0, size), rnd.randint(0, size)
        r = rnd.randint(18, 130)
        c = rnd.choice(palette)
        if rnd.random() < 0.5:
            d.ellipse([x - r, y - r, x + r, y + r], fill=c)
        else:
            d.rectangle([x - r, y - r // 3, x + r, y + r // 3], fill=c)
    for _ in range(18):
        x = rnd.randint(0, size - 200)
        y = rnd.randint(0, size - 20)
        d.rectangle([x, y, x + rnd.randint(60, 220), y + rnd.randint(8, 26)],
                    fill=rnd.choice(palette))
    # bright "botanical shadow" stripes behind the subject
    for k in range(14):
        x0 = rnd.randint(-100, size)
        d.line([x0, -50, x0 + rnd.randint(100, 400), size + 50],
               fill=(20, 20, 30), width=rnd.randint(6, 16))
    bg = bg.filter(ImageFilter.GaussianBlur(2))

    # drop shadow of the object, then the object itself
    alpha = fg.convert("L").point(lambda v: 0 if v > 238 else 255)
    shadow = Image.new("RGB", (size, size), (0, 0, 0))
    shadow.putalpha(alpha.point(lambda v: int(v * 0.35)))
    bg.paste(shadow, (26, 34), shadow)
    bg.paste(fg, (0, 0), alpha)
    return bg


def write_extras(size: int) -> None:
    """S0c inputs: a transparent-background PNG and an oversized JPEG."""
    out_dir = os.path.join(HERE, "out", "10", "inputs")
    os.makedirs(out_dir, exist_ok=True)

    front = render("front", size)
    rgba = front.convert("RGBA")
    px = rgba.load()
    bg = (242, 242, 245)
    for y in range(rgba.size[1]):
        for x in range(rgba.size[0]):
            r, g, b, _ = px[x, y]
            if abs(r - bg[0]) <= 6 and abs(g - bg[1]) <= 6 and abs(b - bg[2]) <= 6:
                px[x, y] = (r, g, b, 0)
    rgba.save(os.path.join(out_dir, "front_transparent.png"))

    big = cluttered_background(render("front", 2048), 2048).resize((6000, 4000), Image.LANCZOS)
    big.save(os.path.join(out_dir, "front_big_6000x4000.jpg"), quality=85)

    for name in ("front_transparent.png", "front_big_6000x4000.jpg"):
        p = os.path.join(out_dir, name)
        with Image.open(p) as im:
            print(f"{name}: {im.size[0]}x{im.size[1]} {im.mode} {os.path.getsize(p) // 1024} KiB")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--size", type=int, default=1024)
    args = ap.parse_args()
    os.makedirs(ASSETS, exist_ok=True)

    front = render("front", args.size)
    front.save(os.path.join(ASSETS, "front.png"))
    cluttered_background(front, args.size).save(os.path.join(ASSETS, "front_bg.png"))
    for v in ("left", "right", "top", "back"):
        render(v, args.size).save(os.path.join(ASSETS, f"{v}.png"))

    write_extras(args.size)

    for name in ("front.png", "front_bg.png", "left.png", "right.png", "top.png", "back.png"):
        p = os.path.join(ASSETS, name)
        with Image.open(p) as im:
            print(f"{name}: {im.size[0]}x{im.size[1]} {os.path.getsize(p) // 1024} KiB")


if __name__ == "__main__":
    main()
