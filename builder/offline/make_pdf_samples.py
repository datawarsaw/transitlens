"""Write small synthetic PDF timetables for tests (standard library only): python make_pdf_samples.py <folder>

The layout follows Finnish regional bus sheets: day codes above the trips, "I" for passing without
stopping, "T" for on request, and an overnight trip. Stops, times and dates are invented.
"""
import sys
import zlib
from pathlib import Path

X = (240, 320, 400, 480)
TITLE = "Testilä - Järvelä - Äänekylä"
PAGE_1 = [
    ("Testilä matkakeskus", "6:05", "", "9:30", "23:40"),
    ("Järvelä", "I", "I", "I", "I"),
    ("Äänekylä", "6:20", "7:40", "9:45", "23:55"),
    ("Yötie th", "6:45", "8:05T", "10:10", "0:20"),
]
PAGE_2 = [
    ("Yötie th", "7:10", "15:10", "", ""),
    ("Äänekylä", "7:35", "15:35", "", ""),
    ("Testilä matkakeskus", "7:50", "15:50", "", ""),
]
LEGEND = ["M-P = maanantai-perjantai", "L = lauantaisin", "I = ohittaa pysähtymättä", "T = ajetaan tarvittaessa",
          "+ = ajetaan 12.8. - 30.9.2026", "1) = ei ajeta juhlapyhinä"]


def text(value: str, x: float, y: float, size: float = 10) -> str:
    raw = value.encode("cp1252").replace(b"\\", b"\\\\").replace(b"(", b"\\(").replace(b")", b"\\)")
    return f"BT /F1 {size} Tf 1 0 0 1 {x} {y} Tm ({raw.decode('latin-1')}) Tj ET\n"


def table(rows, days, title, dates, note="") -> str:
    out = text(title, 60, 500, 16) + text(dates, 60, 480)
    out += text(note, X[2], 463) if note else ""
    out += "".join(text(day, x, 450) for day, x in zip(days, X) if day)
    for i, (name, *cells) in enumerate(rows):
        y = 425 - 24 * i
        out += text(name, 60, y + 1.5) + "".join(text(cell, x, y) for cell, x in zip(cells, X) if cell)
    return out + "".join(text(line, 60, 200 - 14 * i) for i, line in enumerate(LEGEND))


def pdf(pages, extra: str = "") -> bytes:
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(len(pages)))
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>", f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>".encode(),
               b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"]
    for i, content in enumerate(pages):
        data = zlib.compress(content.encode("latin-1"))
        objects.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 540] /Resources << /Font << /F1 3 0 R >> >> "
                       f"/Contents {5 + 2 * i} 0 R >>".encode())
        objects.append(f"<< /Length {len(data)} /Filter /FlateDecode >>\nstream\n".encode() + data + b"\nendstream")
    out, offsets = bytearray(b"%PDF-1.4\n"), []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    start = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
    out += b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets)
    return bytes(out + f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R {extra}>>\nstartxref\n{start}\n%%EOF\n".encode())


def samples() -> dict[str, bytes]:
    dates = "10.8.2026– 6.6.2027"
    minutes = "".join(text(f"{hour:02d}", 60, 480 - 14 * i) + "".join(text(m, 100 + 30 * n, 480 - 14 * i)
                                                                     for n, m in enumerate(("05", "21", "41")))
                      for i, hour in enumerate(range(5, 20)))
    locked = f"/ID [<{'00' * 16}> <{'00' * 16}>] /Encrypt << /Filter /Standard /V 1 /R 2 /P -4 /O <{'11' * 32}> /U <{'22' * 32}> >> "
    return {
        "timetable": pdf([table(PAGE_1, ("M-P", "M-P+", "L", "M-P"), TITLE, dates, "1)"),
                          table(PAGE_2, ("M-P", "M-P"), "Äänekylä - Testilä", dates)]),
        "scan": pdf(["0.8 g 60 60 400 400 re f\n"]),
        "minutes": pdf([minutes]),
        "password": pdf([table(PAGE_1, ("M-P",) * 4, TITLE, dates)], locked),
        "too-much-text": pdf(["".join(text("7:10", 60, 400) for _ in range(20500))]),
        "damaged": b"%PDF-1.4\nThis is not a PDF.",
    }


if __name__ == "__main__":
    folder = Path(sys.argv[1] if len(sys.argv) > 1 else ".")
    folder.mkdir(parents=True, exist_ok=True)
    for name, data in samples().items():
        (folder / f"{name}.pdf").write_bytes(data)
