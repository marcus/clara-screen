#!/usr/bin/env python3
"""Stage one fresh set of Suite 2 inputs without opening any applications."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import struct
import zlib


PAGES = (("ONE", (0.93, 0.96, 1)), ("TWO", (0.95, 1, 0.94)), ("THREE", (1, 0.95, 0.92)))
WIDTH, HEIGHT = 640, 420


def write_atlas(path, token):
    # Leave room for twelve wide letters even with the longest page name.
    size = min(72, 568 // (6 + len(token)))
    try:
        from reportlab.pdfgen import canvas
    except ImportError:
        write_plain_pdf(path, token, size)
        return

    pdf = canvas.Canvas(str(path), pagesize=(612, 792), invariant=1, pageCompression=0)
    for index, (word, color) in enumerate(PAGES, 1):
        pdf.setFillColorRGB(*color)
        pdf.rect(0, 0, 612, 792, stroke=0, fill=1)
        pdf.setFillColorRGB(0.08, 0.16, 0.28)
        pdf.setFont("Helvetica-Bold", size)
        pdf.drawCentredString(306, 436, f"{word}-{token}")
        pdf.setFont("Helvetica", 28)
        pdf.drawCentredString(306, 356, f"Suite 2 Negative-X Page {index} of 3")
        pdf.showPage()
    pdf.save()


def write_plain_pdf(path, token, size):
    # Built-in PDF fonts, three page/content pairs and a byte-offset xref.
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>",
    ]
    for index, (word, color) in enumerate(PAGES, 1):
        label = f"{word}-{token}"
        caption = f"Suite 2 Negative-X Page {index} of 3"
        # Courier advances exactly 0.6 em per character. Tokens are alphanumeric.
        stream = (
            f"{' '.join(map(str, color))} rg 0 0 612 792 re f\n"
            "0.08 0.16 0.28 rg\n"
            f"BT /F {size} Tf {306 - len(label)*size*0.3:.1f} 436 Td ({label}) Tj ET\n"
            f"BT /F 28 Tf {306 - len(caption)*8.4:.1f} 356 Td ({caption}) Tj ET\n"
        )
        objects.append(
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            "/Resources << /Font << /F 3 0 R >> >> "
            f"/Contents {len(objects)+2} 0 R >>"
        )
        objects.append(f"<< /Length {len(stream)} >>\nstream\n{stream}endstream")

    data = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(f"{number} 0 obj\n{obj}\nendobj\n".encode("ascii"))
    start = len(data)
    count = len(objects) + 1
    data.extend(f"xref\n0 {count}\n0000000000 65535 f \n".encode("ascii"))
    for offset in offsets:
        data.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
    data.extend(f"trailer\n<< /Size {count} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n".encode("ascii"))
    path.write_bytes(data)


# Five columns per glyph, low bit at the top. Preserve case without system fonts.
GLYPHS = dict(zip(
    "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz ",
    """
    3e5149453e 00427f4000 4261514946 2141454b31 1814127f10
    2745454539 3c4a494930 0171090503 3649494936 064949291e
    7e1111117e 7f49494936 3e41414122 7f4141221c 7f49494941
    7f09090901 3e4149497a 7f0808087f 00417f4100 204040403f
    7f08142241 7f40404040 7f020c027f 7f0408107f 3e4141413e
    7f09090906 3e4151215e 7f09192946 4649494931 01017f0101
    3f4040403f 1f2040201f 7f2018207f 6314081463 0304780403 6151494543
    2054545478 7f48444438 3844444420 384444487f 3854545418
    087e090102 0c5252523e 7f08040478 00447d4000 2040443d00
    7f10284400 00417f4000 7c04180478 7c08040478 3844444438
    7c14141408 081414187c 7c08040408 4854545424 043f444020
    3c4040207c 1c2040201c 3c4030403c 4428102844 0c5050503c 4464544c44
    0000000000
    """.split()
))


def write_source(path, token):
    background = bytes((242, 246, 250))
    green = bytes((34, 165, 89))
    ink = bytes((20, 35, 55))
    rows = [bytearray(background * WIDTH) for _ in range(HEIGHT)]
    for y in range(60, 321):
        half = (y - 60) * 180 // 260
        rows[y][3*(320-half):3*(321+half)] = green * (2*half + 1)

    label = f"TOKEN {token}"
    scale = min(6, (WIDTH - 40) // (6 * len(label)))
    left = (WIDTH - 6 * scale * len(label)) // 2
    for i, char in enumerate(label):
        for column, bits in enumerate(bytes.fromhex(GLYPHS[char])):
            x = left + (6*i + column) * scale
            for dy in range(7 * scale):
                if bits & (1 << (dy // scale)):
                    rows[340 + dy][3*x:3*(x+scale)] = ink * scale

    try:
        from PIL import Image
    except ImportError:
        def chunk(kind, data):
            return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

        header = struct.pack(">IIBBBBB", WIDTH, HEIGHT, 8, 2, 0, 0, 0)
        pixels = zlib.compress(b"".join(b"\0" + row for row in rows))
        path.write_bytes(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", pixels) + chunk(b"IEND", b""))
    else:
        Image.frombytes("RGB", (WIDTH, HEIGHT), b"".join(rows)).save(path)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out_dir", type=Path)
    parser.add_argument("token")
    args = parser.parse_args()
    token = args.token
    if not re.fullmatch(r"[A-Za-z0-9]{4,12}", token):
        parser.error("TOKEN must be 4 to 12 ASCII letters or digits")
    try:
        args.out_dir.mkdir(mode=0o700, parents=True)
    except FileExistsError:
        parser.error("choose a new output directory for each trial")
    root = args.out_dir.resolve()
    (root / "s04").mkdir()
    bench = root / "bench.html"
    pdf = root / f"Atlas-{token}.pdf"
    png = root / "s04" / f"Source-{token}.png"
    bench.write_bytes(Path(__file__).with_name("bench.html").read_bytes())
    write_atlas(pdf, token)
    write_source(png, token)
    manifest = {
        "root": str(root), "token": token, "benchHtml": str(bench),
        "atlasPdf": str(pdf), "s04Dir": str(png.parent), "sourcePng": str(png),
        "hashes": {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
                   for p in (bench, pdf, png)},
    }
    output = json.dumps(manifest, indent=2)
    (root / "manifest.json").write_text(output + "\n", encoding="utf-8")
    print(output)


if __name__ == "__main__":
    main()
