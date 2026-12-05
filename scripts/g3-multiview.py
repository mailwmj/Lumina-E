#!/usr/bin/env python3
"""G3a 夹具图生成（只用已安装的 Pillow，无 numpy 依赖）。

生成两类图：
1. `subject.png`：带透明底的单图 subject（单图 textured 用例）。
2. `object/{front,back,left,right,top}.png`：同一个「锤子形」物体的
   正交投影平涂视图，用于**非对称多视图对照**。

物体几何（右手系，单位任意，1 单位 = 1.2 px）：
  - 锤头（head）：X ∈ [-100, 100]，Y ∈ [-150, 150]，Z ∈ [-60, 60]
  - 锤柄（handle）：X ∈ [-30, 30]，Y ∈ [-30, 30]，Z ∈ [-420, -60]（从锤头背面沿 -Z 伸出）

因此：
  - 正视（从 +Z 看）：只有锤头 200×300 的矩形，锤柄被锤头完全遮住（2D 轮廓对称、不给出深度信息）。
  - 背视（从 -Z 看）：同样是 200×300 轮廓（锤柄端面 60×60 落在锤头轮廓内）。
  - 左视/右视：锤头 120 深 × 300 高 + 360 长的锤柄 → 明显 T/L 形，且左右镜像。
  - 顶视：锤头 200×120 + 60 宽 × 360 长的锤柄 → L 形。

判据（写进 G3a 报告，先定后测）：多视图结果的三轴归一化包围盒中，
相对正视图基线的最大单轴差值 ≥ 0.20（即物体最大尺寸的 20%），且「伸出侧」顶点质量
（超出该轴半程 60% 的顶点占比）≥ 基线 3 倍，才算视角被真正使用。
"""

from __future__ import annotations

import os
import sys
from PIL import Image, ImageDraw

SCALE = 1.2
CANVAS = 640
SUPERSAMPLE = 4
HEAD = {"x": (-100.0, 100.0), "y": (-150.0, 150.0), "z": (-60.0, 60.0)}
HANDLE = {"x": (-30.0, 30.0), "y": (-30.0, 30.0), "z": (-420.0, -60.0)}
HEAD_COLOR = (96, 148, 210, 255)
HEAD_EDGE = (58, 96, 152, 255)
HANDLE_COLOR = (214, 128, 74, 255)
HANDLE_EDGE = (152, 84, 44, 255)


def project(axis_u: str, axis_v: str):
    """把两个 3D 盒子投影到 (u, v) 平面；返回 [(u0,u1,v0,v1), fill, edge]，锤柄在锤头之下。"""
    planes = []
    for solid, fill, edge in (
        (HANDLE, HANDLE_COLOR, HANDLE_EDGE),
        (HEAD, HEAD_COLOR, HEAD_EDGE),
    ):
        planes.append((
            (solid[axis_u][0], solid[axis_u][1], solid[axis_v][0], solid[axis_v][1]),
            fill,
            edge,
        ))
    return planes


def render(planes, flip_u: bool = False, flip_v: bool = False) -> Image.Image:
    u0 = min(rect[0] for rect, _, _ in planes)
    u1 = max(rect[1] for rect, _, _ in planes)
    v0 = min(rect[2] for rect, _, _ in planes)
    v1 = max(rect[3] for rect, _, _ in planes)
    width = (u1 - u0) * SCALE * SUPERSAMPLE
    height = (v1 - v0) * SCALE * SUPERSAMPLE
    if width > CANVAS * SUPERSAMPLE or height > CANVAS * SUPERSAMPLE:
        raise SystemExit("object does not fit the canvas")

    canvas = Image.new("RGBA", (CANVAS * SUPERSAMPLE, CANVAS * SUPERSAMPLE), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)
    offset_u = (CANVAS - (u1 - u0) * SCALE) / 2 * SUPERSAMPLE
    offset_v = (CANVAS - (v1 - v0) * SCALE) / 2 * SUPERSAMPLE

    def x_of(u: float) -> float:
        span = (u1 - u) if flip_u else (u - u0)
        return offset_u + span * SCALE * SUPERSAMPLE

    def y_of(v: float) -> float:
        span = (v1 - v) if flip_v else (v - v0)
        return offset_v + span * SCALE * SUPERSAMPLE

    for rect, fill, edge in planes:
        xs = sorted((x_of(rect[0]), x_of(rect[1])))
        ys = sorted((y_of(rect[2]), y_of(rect[3])))
        draw.rectangle([xs[0], ys[0], xs[1], ys[1]], fill=fill, outline=edge, width=2 * SUPERSAMPLE)
    return canvas.resize((CANVAS, CANVAS), Image.LANCZOS)


def subject() -> Image.Image:
    canvas = Image.new("RGBA", (768, 768), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)
    # 玩具机器人：身体、头、眼睛、天线、手臂 —— 多色平面造型，透明底。
    draw.rounded_rectangle([288, 300, 480, 560], radius=36, fill=(238, 170, 76, 255), outline=(176, 116, 40, 255), width=6)
    draw.rounded_rectangle([252, 428, 288, 536], radius=18, fill=(120, 152, 196, 255), outline=(76, 100, 136, 255), width=4)
    draw.rounded_rectangle([480, 428, 516, 536], radius=18, fill=(120, 152, 196, 255), outline=(76, 100, 136, 255), width=4)
    draw.rounded_rectangle([300, 168, 468, 312], radius=30, fill=(176, 200, 226, 255), outline=(112, 136, 168, 255), width=6)
    draw.ellipse([330, 206, 378, 254], fill=(52, 70, 96, 255))
    draw.ellipse([390, 206, 438, 254], fill=(52, 70, 96, 255))
    draw.rectangle([348, 272, 420, 288], fill=(52, 70, 96, 255))
    draw.line([384, 168, 384, 116], fill=(196, 92, 86, 255), width=10)
    draw.ellipse([366, 92, 402, 128], fill=(226, 96, 88, 255))
    draw.rounded_rectangle([316, 560, 356, 620], radius=14, fill=(120, 152, 196, 255), outline=(76, 100, 136, 255), width=4)
    draw.rounded_rectangle([412, 560, 452, 620], radius=14, fill=(120, 152, 196, 255), outline=(76, 100, 136, 255), width=4)
    draw.rounded_rectangle([334, 348, 434, 418], radius=16, fill=(248, 208, 120, 255), outline=(176, 116, 40, 255), width=4)
    return canvas


def main() -> int:
    out = sys.argv[1] if len(sys.argv) > 1 else "assets"
    os.makedirs(os.path.join(out, "object"), exist_ok=True)
    subject().save(os.path.join(out, "subject.png"))
    # 不透明背景版本：抠图用例要求输入本身没有 alpha，才能证明输出的透明是抠出来的。
    opaque = Image.new("RGB", subject().size, (236, 238, 242))
    opaque.paste(subject(), (0, 0), subject())
    opaque.save(os.path.join(out, "subject_opaque.png"))

    views = {
        # 正视（+Z 看向原点）：u = X，v = Y；锤柄被锤头遮住。
        "front": project("x", "y"),
        # 背视（-Z 看向原点）：u 左右翻转。
        "back": project("x", "y"),
        # 左视（-X 看向原点）：u = -Z（锤柄在画面左侧），v = Y。
        "left": project("z", "y"),
        # 右视（+X 看向原点）：u = -Z 的画面方向翻转 → 锤柄在画面右侧。
        "right": project("z", "y"),
        # 顶视（+Y 向下看）：u = X，v = +Z（锤柄朝画面下方）。
        "top": project("x", "z"),
    }
    flips = {"front": (False, False), "back": (True, False), "left": (False, False), "right": (True, False), "top": (False, False)}
    for name, planes in views.items():
        flip_u, flip_v = flips[name]
        image = render(planes, flip_u=flip_u, flip_v=flip_v)
        image.save(os.path.join(out, "object", f"{name}.png"))
    print(os.path.join(out, "subject.png"))
    print(os.path.join(out, "subject_opaque.png"))
    for name in views:
        print(os.path.join(out, "object", f"{name}.png"))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
