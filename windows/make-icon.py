#!/usr/bin/env python3
"""Draws the allstarVCR icon (the website's favicon.svg: an amber cassette with a red record dot on a
dark rounded square) and writes windows/allstarvcr.ico with every size Windows uses (16-256 px).

    python3 windows/make-icon.py [out.ico] [--png preview.png]

Plain Python (no Pillow): the shapes are simple, so each pixel is sampled 6x6 times for smooth
edges, and the .ico holds PNG images (supported since Windows Vista).
"""
import math
import struct
import sys
import zlib

SIZES = (16, 20, 24, 32, 40, 48, 64, 96, 128, 256)
BG = (0x09, 0x09, 0x0B)
AMBER = (0xF5, 0x9E, 0x0B)
RED = (0xEF, 0x44, 0x44)


def rrect(px, py, x, y, w, h, r):
    """Signed distance from (px, py) to a rounded rectangle (negative inside)."""
    cx, cy, bx, by = x + w / 2, y + h / 2, w / 2 - r, h / 2 - r
    qx, qy = abs(px - cx) - bx, abs(py - cy) - by
    return math.hypot(max(qx, 0), max(qy, 0)) + min(max(qx, qy), 0) - r


def circle(px, py, cx, cy, r):
    return math.hypot(px - cx, py - cy) - r


def shapes(size):
    """favicon.svg, on its 64-unit grid. Small sizes get thicker lines so they don't vanish."""
    thick = 1.0 if size >= 48 else 1.35 if size >= 24 else 1.6
    sw = 4 * thick
    rw = 3 * thick
    return [
        (BG, lambda x, y: rrect(x, y, 0, 0, 64, 64, 14)),
        (AMBER, lambda x, y: abs(rrect(x, y, 8, 18, 48, 28, 5)) - sw / 2),
        (RED, lambda x, y: circle(x, y, 22, 32, 5 + (thick - 1) * 1.5)),
        (AMBER, lambda x, y: abs(circle(x, y, 42, 32, 5)) - rw / 2),
    ]


def render(size, ss=6):
    """RGBA bytes, rows top to bottom."""
    layers = shapes(size)
    scale = 64 / size
    out = bytearray()
    for py in range(size):
        for px in range(size):
            r = g = b = a = 0.0  # premultiplied
            for sy in range(ss):
                for sx in range(ss):
                    x = (px + (sx + 0.5) / ss) * scale
                    y = (py + (sy + 0.5) / ss) * scale
                    cr = cg = cb = ca = 0.0
                    for color, dist in layers:
                        if dist(x, y) <= 0:  # painter's order: later shapes cover earlier ones
                            cr, cg, cb, ca = color[0], color[1], color[2], 1.0
                    r, g, b, a = r + cr * ca, g + cg * ca, b + cb * ca, a + ca
            n = ss * ss
            alpha = a / n
            if alpha:
                out += bytes((round(r / a), round(g / a), round(b / a), round(alpha * 255)))
            else:
                out += b"\0\0\0\0"
    return bytes(out)


def png(size, rgba):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    raw = b"".join(b"\0" + rgba[y * size * 4:(y + 1) * size * 4] for y in range(size))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def ico(images):
    head = struct.pack("<HHH", 0, 1, len(images))
    offset = 6 + 16 * len(images)
    entries, data = b"", b""
    for size, blob in images:
        entries += struct.pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(blob), offset + len(data))
        data += blob
    return head + entries + data


def main():
    args = sys.argv[1:]
    preview = None
    if "--png" in args:
        i = args.index("--png")
        preview = args[i + 1]
        del args[i:i + 2]
    out = args[0] if args else "windows/allstarvcr.ico"
    images = [(s, png(s, render(s))) for s in SIZES]
    with open(out, "wb") as f:
        f.write(ico(images))
    if preview:
        with open(preview, "wb") as f:
            f.write(dict(images)[256])
    print(f"wrote {out} ({', '.join(str(s) for s in SIZES)} px)")


if __name__ == "__main__":
    main()
