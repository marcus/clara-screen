"""Generate a synthetic Letter PDF in memory and check each printed page with Poppler."""

import hashlib
import json
import subprocess
import time

LINES = ("Station 1 LARCH694", "Station 2 INLET382", "Station 3 QUARTZ517")


def fixture(lines=LINES):
    objects = [
        "<< /Type /Catalog /Pages 2 0 R >>",
        "<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R] /Count 3 >>",
        "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    for line, y in zip(lines, (702, 396, 90), strict=True):
        stream = f"BT /F1 16 Tf 72 {y} Td ({line}) Tj ET\n"
        objects.extend([
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            "/Resources << /Font << /F1 3 0 R >> >> "
            + f"/Contents {len(objects) + 2} 0 R >>",
            f"<< /Length {len(stream)} >>\nstream\n{stream}endstream",
        ])
    pdf = "%PDF-1.4\n"
    offsets = []
    for i, obj in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf += f"{i} 0 obj\n{obj}\nendobj\n"
    count = len(objects) + 1
    xref = len(pdf)
    pdf += f"xref\n0 {count}\n0000000000 65535 f \n"
    pdf += "".join(f"{o:010d} 00000 n \n" for o in offsets)
    return (pdf + f"trailer\n<< /Size {count} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").encode("ascii")


def verify(text, lines=LINES):
    pages = text.split("\f")
    if pages[-1] == "":
        pages.pop()
    return tuple(page.strip() for page in pages) == lines


def offline(lines=LINES):
    pdf = fixture(lines)
    start = time.monotonic_ns()
    result = subprocess.run(
        ["pdftotext", "-enc", "UTF-8", "-", "-"], input=pdf,
        capture_output=True, check=True, timeout=5,
    )
    elapsed = time.monotonic_ns() - start
    text = result.stdout.decode("utf-8")
    if not verify(text, lines):
        raise ValueError("missing or incorrect printed page")
    return dict(capability="offline-text", sha256=hashlib.sha256(pdf).hexdigest(),
                pages=3, extractionMicros=elapsed // 1000)


if __name__ == "__main__":
    print(json.dumps(offline()))
