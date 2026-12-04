#!/usr/bin/env python3
"""S0c — analyse the PNGs produced by 10-cutout.mjs.

For every file in out/10/downloads/*.png it reports:
  - PNG IHDR colour type (6 = RGBA / 4 = grey+alpha / 2 = RGB / 3 = palette)
    and bit depth → whether the format *can* carry alpha at all;
  - transparent-pixel ratio (alpha == 0), semi-transparent ratio (0 < alpha < 255),
    and mean alpha over the non-transparent area;
  - dimensions, compared with the corresponding input image (是否与原图一致).

Usage: python3 10b-analyze-cutout.py            # writes out/10/analysis.json
       (needs Pillow; no network)
"""

from __future__ import annotations

import glob
import json
import os
import struct

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
DOWNLOADS = os.path.join(HERE, "out", "10", "downloads")
INPUTS = os.path.join(HERE, "out", "10", "inputs")
ASSETS = os.path.join(HERE, "assets")

# case key → input file used for that case in 10-cutout.mjs
CASE_INPUTS = {
    "lite": os.path.join(ASSETS, "front_bg.png"),
    "flash": os.path.join(ASSETS, "front_bg.png"),
    "transparent": os.path.join(INPUTS, "front_transparent.png"),
    "big": os.path.join(INPUTS, "front_big_6000x4000.jpg"),
}

COLOR_TYPE = {0: "greyscale", 2: "RGB", 3: "palette", 4: "greyscale+alpha", 6: "RGBA"}


def ihdr(path: str) -> dict:
    with open(path, "rb") as fh:
        head = fh.read(33)
    if head[:8] != b"\x89PNG\r\n\x1a\n":
        return {"error": "not a PNG"}
    width, height = struct.unpack(">II", head[16:24])
    bit_depth, color_type = head[24], head[25]
    return {
        "width": width,
        "height": height,
        "bit_depth": bit_depth,
        "color_type": color_type,
        "color_type_name": COLOR_TYPE.get(color_type, f"unknown({color_type})"),
        "has_alpha_channel": color_type in (4, 6) or (color_type == 3 and b"tRNS" in head),
    }


def alpha_stats(path: str) -> dict:
    with Image.open(path) as im:
        rgba = im.convert("RGBA")
        alpha = rgba.getchannel("A")
        hist = alpha.histogram()
    total = sum(hist)
    zero = hist[0]
    full = hist[255]
    partial = total - zero - full
    opaque_area = full + partial
    mean_over_subject = (
        sum(i * n for i, n in enumerate(hist) if i > 0) / opaque_area if opaque_area else 0.0
    )
    return {
        "total_pixels": total,
        "transparent_ratio": round(zero / total, 4),
        "opaque_ratio": round(full / total, 4),
        "semi_transparent_ratio": round(partial / total, 4),
        "mean_alpha_over_subject": round(mean_over_subject, 2),
    }


def main() -> None:
    files = sorted(glob.glob(os.path.join(DOWNLOADS, "*.png")))
    if not files:
        print(f"no PNG under {os.path.relpath(DOWNLOADS, HERE)} — cutout 未运行成功（402 阻断）时这是预期的")
        return

    report = []
    for f in files:
        case = os.path.splitext(os.path.basename(f))[0]
        entry = {"file": os.path.relpath(f, HERE), "bytes": os.path.getsize(f), "ihdr": ihdr(f)}
        try:
            entry["alpha"] = alpha_stats(f)
        except Exception as exc:  # noqa: BLE001
            entry["alpha_error"] = str(exc)
        src = CASE_INPUTS.get(case)
        if src and os.path.exists(src):
            with Image.open(src) as im:
                entry["input"] = {"file": os.path.relpath(src, HERE), "size": list(im.size), "mode": im.mode}
            entry["same_size_as_input"] = entry["ihdr"].get("width") == entry["input"]["size"][0] and entry["ihdr"].get(
                "height"
            ) == entry["input"]["size"][1]
        report.append(entry)
        a = entry.get("alpha", {})
        print(
            f"{case}: {entry['ihdr'].get('width')}x{entry['ihdr'].get('height')} "
            f"{entry['ihdr'].get('color_type_name')} alpha={entry['ihdr'].get('has_alpha_channel')} "
            f"透明={a.get('transparent_ratio')} 半透明={a.get('semi_transparent_ratio')} "
            f"同尺寸={entry.get('same_size_as_input')}"
        )

    out = os.path.join(HERE, "out", "10", "analysis.json")
    with open(out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2)
    print(f"→ {os.path.relpath(out, HERE)}")


if __name__ == "__main__":
    main()
