"""Browser QA for the single-file GTFS Builder (builder/offline/index.html).

Loads the page in Chrome under the documented Content-Security-Policy, switches the network off,
then fixes and exports the Demo sample and maps a synthetic Polish workbook. It also checks the
mapping layout at six widths, works through it by keyboard, and edits, routes and exports the
Network sample on the map. Exported feeds must
match the Python engine. Writes the downloads, screenshots and ``manifest.json``.

    uv run --with playwright==1.64.0 python scripts/qa_offline.py --out-dir out/offline-qa
    uv run --with playwright==1.64.0 python scripts/qa_offline.py --url https://host/builder/

It also imports a synthetic Finnish PDF timetable, resolves every open question, adds details
and exports it, and checks that scans and other unsupported PDFs are refused.

Uses synthetic files only. Any failed check exits non-zero.
"""

from __future__ import annotations

import argparse
import csv
import importlib.util
import io
import json
import re
import shutil
import sys
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from openpyxl import load_workbook
from playwright.sync_api import Page, expect, sync_playwright
from qa_builder import BUILDER, ROOT, VALIDATOR_SHA256, QAError, check, sha256, validate

OFFLINE = BUILDER / "offline"
CSP = re.search(r"^Content-Security-Policy: (.+)$", (OFFLINE / "README.md").read_text(encoding="utf-8"), re.M).group(1)
# Worked out by hand from builder/offline/make_carrier_sample.py.
CARRIER_TIMES = {
    ("R07", "ROB"): [[("001", "08:00:00"), ("002", "08:10:00"), ("003", "08:20:00")],
                     [("001", "09:00:00"), ("003", "09:20:00")]],
    ("R22", "SOB"): [[("001", "23:50:00"), ("002", "24:10:00"), ("003", "24:20:00")]],
}
# Worked out by hand from builder/offline/make_pdf_samples.py. "M-P" runs twice, "M-P+" and "L" once.
PDF_TRIPS = {
    "S1": ("1111100", "20260810", "20270606", [["06:05:00", "06:20:00", "06:45:00"], ["23:40:00", "23:55:00", "24:20:00"]]),
    "S2": ("1111100", "20260812", "20260930", [["07:40:00", "08:05:00"]]),
    "S3": ("0000010", "20260810", "20270606", [["09:30:00", "09:45:00", "10:10:00"]]),
}
PDF_REFUSALS = {
    "scan": "This page has no text, only pictures or drawings",
    "minutes": "This page lists minutes under each hour",
    "too-much-text": "too much text to read safely",
    "password": "protected with a password",
    "damaged": "not a readable PDF",
}
# Stops 001, 002, 003, 002, 001 along the synthetic corridor road in the page's sample data.
_TO_BETA = [(52.1, 21.1), (52.102, 21.105), (52.106, 21.108), (52.11, 21.11)]
_TO_CENTRAL = [(52.113, 21.116), (52.12, 21.12)]
ROAD_TRIP_01 = _TO_BETA + _TO_CENTRAL + [_TO_CENTRAL[0], *_TO_BETA[::-1]]
# Visible parts of the mapping panel that are narrower than it, or that sit beside another part.
LAYOUT_PROBLEMS = """() => {
  const panel = document.querySelector('#cm-review'), css = getComputedStyle(panel), box = panel.getBoundingClientRect();
  const left = box.left + parseFloat(css.paddingLeft) + parseFloat(css.borderLeftWidth);
  const right = box.right - parseFloat(css.paddingRight) - parseFloat(css.borderRightWidth);
  const found = []; let bottom = box.top;
  for (const part of panel.children) {
    const r = part.getBoundingClientRect();
    if (!r.height) continue;
    if (Math.abs(r.left - left) > 1 || Math.abs(r.right - right) > 1) found.push(part.className + ' is not full width');
    if (r.top < bottom - 1) found.push(part.className + ' overlaps or sits beside the previous part');
    bottom = r.bottom;
  }
  return found;
}"""
FOCUS_NAME = "() => { const e = document.activeElement; return (e.id + ' ' + e.textContent).trim(); }"
FOCUS_VISIBLE = """() => {
  const e = document.activeElement, css = getComputedStyle(e), r = e.getBoundingClientRect();
  return e !== document.body && css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) > 0
    && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
}"""


def serve(page_bytes: bytes) -> tuple[ThreadingHTTPServer, str]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            found = self.path == "/builder/"
            self.send_response(200 if found else 404)
            # Without a length, Chrome accepts a page that was cut short.
            self.send_header("Content-Length", str(len(page_bytes) if found else 0))
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Security-Policy", CSP)
            self.end_headers()
            if found:
                self.wfile.write(page_bytes)

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, f"http://127.0.0.1:{server.server_port}/builder/"


def tables(data: bytes) -> dict[str, list[list[str]]]:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        check(archive.testzip() is None, "Exported ZIP is damaged")
        return {n: list(csv.reader(io.StringIO(archive.read(n).decode("utf-8"), newline="")))
                for n in archive.namelist()}


def download(page: Page, button: str, target: Path) -> bytes:
    with page.expect_download() as info:
        page.get_by_role("button", name=button).or_(page.get_by_role("link", name=button)).click()
    info.value.save_as(target)
    return target.read_bytes()


def open_mapping(page: Page, path: Path) -> None:
    page.locator("#picker").set_input_files(path)
    expect(page.get_by_role("heading", name="Review workbook mapping")).to_be_visible()


def import_workbook(page: Page, path: Path) -> None:
    open_mapping(page, path)
    page.get_by_role("button", name="Apply & validate").last.click()
    expect(page.locator("#notice")).to_contain_text(f"Imported {path.name}")


def export(page: Page, engine, name: str, out: Path) -> bytes:
    """Export both files; the Python engine must build the same tables from the Excel copy."""
    expect(page.locator("#app")).to_contain_text("Ready to export")
    feed = download(page, "Download GTFS ZIP", out / f"{name}.zip")
    book = engine.parse_xlsx(download(page, "Save edited Excel", out / f"{name}-edited.xlsx"))
    check(not (issues := engine.validate(book)), f"{name}: the Python engine reports {issues}")
    check(tables(feed) == tables(engine.build_zip(book)), f"{name}: the browser and Python feeds differ")
    print(f"PASS {name}: the browser export matches the Python engine")
    return feed


def guided_demo(page: Page, out: Path) -> bytes:
    page.locator("#b1").click()
    page.locator("#b2").click()
    shown = page.locator("#app details code").text_content()
    feed = download(page, "Download GTFS ZIP", out / "guided-demo.zip")
    check(sha256(feed) == shown, "Guided Demo: the ZIP does not match the hash on the page")
    print("PASS guided Demo: two fixes, and the ZIP matches the hash on the page")
    return feed


def imported_demo(page: Page, engine, out: Path) -> bytes:
    import_workbook(page, BUILDER / "Demo.xlsx")
    expect(page.locator("#app")).to_contain_text("2 blocking errors")
    expect(page.get_by_role("button", name="Download GTFS ZIP")).to_be_disabled()
    for cell in ("Times!A4", "Times!D3"):
        page.get_by_role("button", name=cell).click()
        page.locator("#suggest").click()
        page.locator("#editor").get_by_role("button", name="Apply & validate").click()
    return export(page, engine, "demo", out)


def carrier_workbook(out: Path) -> Path:
    spec = importlib.util.spec_from_file_location("carrier", OFFLINE / "make_carrier_sample.py")
    sample = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sample)
    workbook = out / "carrier.xlsx"
    sample.write(workbook)
    return workbook


def mapping_layout(page: Page, workbook: Path, out: Path) -> None:
    """Every part of the mapping screen must use the full panel width, one below the other."""
    size = page.viewport_size
    for view in ("Mapping", "Normalized preview"):
        open_mapping(page, workbook)
        page.get_by_role("button", name=view, exact=True).click()
        for width in (1280, 1024, 821, 820, 390, 320):
            page.set_viewport_size({"width": width, "height": 900})
            problems = page.evaluate(LAYOUT_PROBLEMS)
            check(not problems, f"Mapping layout ({view}, {width}px): {problems}")
            no_overflow(page)
        page.set_viewport_size(size)
        page.screenshot(path=out / f"{view.split()[-1].lower()}.png", full_page=True)
        page.get_by_role("button", name="Cancel").last.click()
        expect(page.locator("#cm-review")).to_have_count(0)
    print("PASS mapping layout: one full-width column from 320 to 1280 px")


def keyboard(page: Page, workbook: Path) -> None:
    """Map and edit without a pointer. The focused control must stay visible and must not get lost."""
    def press(key: str) -> None:
        page.keyboard.press(key)
        check(page.evaluate(FOCUS_VISIBLE), f"No visible focus after {key}: {page.evaluate(FOCUS_NAME)}")

    def tab_to(name: str) -> None:
        for _ in range(80):
            press("Tab")
            if name in page.evaluate(FOCUS_NAME):
                return
        raise QAError(f"Tab does not reach {name}")

    open_mapping(page, workbook)
    expect(page.locator("#cm-title")).to_be_focused()
    tab_to("cm-sheet-select")
    sheet = page.locator("#cm-sheet-select")
    before = sheet.input_value()
    press("ArrowDown")
    expect(sheet).to_be_focused()
    check(sheet.input_value() != before, "The source sheet did not change from the keyboard")
    for _ in range(80):
        if "Reset detected" in page.evaluate(FOCUS_NAME):
            break
        press("Shift+Tab")
    press("Enter")
    expect(sheet).to_have_value(before)
    tab_to("Apply & validate")
    page.keyboard.press("Enter")
    expect(page.locator("#notice")).to_contain_text(f"Imported {workbook.name}")
    cell = page.locator(".grid td button").first
    cell.focus()
    page.keyboard.press("Enter")
    expect(page.locator("#cellInput")).to_be_focused()
    page.keyboard.press("Escape")
    expect(page.locator("#editor")).to_be_hidden()
    expect(cell).to_be_focused()
    print("PASS keyboard: mapped a sheet, reset, applied and opened a cell without a pointer")


def carrier(page: Page, engine, workbook: Path, out: Path) -> bytes:
    import_workbook(page, workbook)
    feed = export(page, engine, "carrier-feed", out)
    files = tables(feed)
    times: dict[str, list] = {}
    for trip, arrival, _, stop, _ in files["stop_times.txt"][1:]:
        times.setdefault(trip, []).append((stop, arrival))
    actual: dict[tuple, list] = {}
    for route, service, trip in files["trips.txt"][1:]:
        actual.setdefault((route, service), []).append(times[trip])
    check({k: sorted(v) for k, v in actual.items()} == CARRIER_TIMES, f"Carrier trips are wrong: {actual}")
    names = [row[1] for row in files["stops.txt"][1:]]
    check(names == ["Dworzec", "Rynek", "Zażółć"], f"Carrier stop names are wrong: {names}")
    print("PASS carrier: a Polish workbook outside the template maps to the expected trips")
    return feed


def open_editor(page: Page, path: Path) -> None:
    import_workbook(page, path)
    if page.locator("#p6-dock-host").is_hidden():
        page.locator("#p6-aside-open").click()
    expect(page.locator("#p6-dock-host")).to_be_visible()


def shapes_feed(page: Page, engine, name: str, out: Path) -> tuple[bytes, dict[str, list[list[str]]], list[str]]:
    """Export with shapes. Only shape_id and shapes.txt may differ from the Python engine's feed."""
    feed = download(page, "Download GTFS ZIP", out / f"{name}.zip")
    files = tables(feed)
    expected = tables(engine.build_zip(engine.parse_xlsx(download(page, "Save edited Excel", out / f"{name}.xlsx"))))
    header, *points = files["shapes.txt"]
    check(header == ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence", "shape_dist_traveled"], name)
    shapes: dict[str, list] = {}
    for shape, lat, lon, sequence, distance in points:
        shapes.setdefault(shape, []).append((float(lat), float(lon), int(sequence), float(distance)))
    for shape, rows in shapes.items():
        check([row[2] for row in rows] == list(range(1, len(rows) + 1)), f"{shape}: wrong sequence")
        check(all(a[3] < b[3] for a, b in zip(rows, rows[1:])), f"{shape}: distance does not increase")
    trips = files["trips.txt"]
    check({row[3] for row in trips[1:]} == set(shapes), f"{name}: trips and shapes do not match")
    plain = {**files, "trips.txt": [row[:3] for row in trips]}
    del plain["shapes.txt"]
    check(plain == expected, f"{name}: adding shapes changed other tables")
    stops = {row[0]: (float(row[2]), float(row[3])) for row in files["stops.txt"][1:]}
    for _, _, trip, shape in trips[1:]:
        line = iter([row[:2] for row in shapes[shape]])
        served = [stops[row[3]] for row in files["stop_times.txt"][1:] if row[0] == trip]
        check(all(stop in line for stop in served), f"{trip}: the shape misses a stop or has the wrong order")
    first = [row[:2] for row in shapes[trips[1][3]]]
    return feed, files, first


def map_editor(page: Page, engine, out: Path) -> dict[str, bytes]:
    size = page.viewport_size
    badge, bar = page.locator("#p6-dock-badge"), page.locator("#p6-sample-bar")
    status = page.locator(".p6-statusbar [role=status]")

    # A guided sample leads to the map without a file.
    page.locator("#nav").get_by_role("button", name="Network.xlsx").click()
    expect(page.locator("#p6-dock")).to_be_hidden()
    page.locator("#p6-open-sample").click()
    expect(page.locator("#p6-dock-host")).to_be_visible()
    expect(bar).to_contain_text("synthetic roads")
    print("PASS map from a guided sample: opens an editable copy")

    # An imported Network workbook: mixed geometry, labelled as synthetic.
    open_editor(page, BUILDER / "Network.xlsx")
    expect(badge).to_contain_text("not road-routed")
    page.locator("#p6-sample-load").click()
    expect(badge).to_have_text("Mixed: road-routed + schematic")
    expect(bar).to_contain_text("14 segments follow them and 2 stay straight")
    expect(page.locator("#p6-attribution")).to_have_text("Synthetic sample map (CC0-1.0), not real places or streets")
    hidden = page.evaluate("""() => { const boxes = [...document.querySelectorAll('.p6-map-overlay-bl > *')].filter(e => !e.hidden)
        .map(e => e.getBoundingClientRect());
      const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      const stops = [...document.querySelectorAll('.p6-stop-marker')].filter(m => boxes.some(b => hit(m.getBoundingClientRect(), b)));
      return [stops.map(m => m.dataset.stopId), boxes.some((a, i) => boxes.slice(i + 1).some(b => hit(a, b)))]; }""")
    check(hidden == [[], False], f"Map labels cover stops or each other: {hidden}")
    page.locator("#p6-include-shapes").check()
    roads, _, first = shapes_feed(page, engine, "network-roads", out)
    check(first == ROAD_TRIP_01, f"trip_01 does not follow the synthetic roads: {first}")
    print("PASS mixed shapes: roads where they exist, straight lines elsewhere, stops on every shape")

    # The sample roads also work as files, and a visitor's own file is not labelled synthetic.
    with page.expect_download() as info:
        page.locator("#p6-sample-roads").click()
    info.value.save_as(out / "roads.geojson")
    page.locator("#p6-tab-shapes").click()
    page.locator("#p6-road-file").set_input_files(out / "roads.geojson")
    expect(status).to_contain_text("Loaded local road graph")
    expect(badge).to_have_text("Mixed: road-routed + schematic")
    own = json.loads((out / "roads.geojson").read_text(encoding="utf-8"))
    del own["attribution"]
    page.locator("#p6-road-file").set_input_files(
        {"name": "own.geojson", "mimeType": "application/json", "buffer": json.dumps(own).encode()})
    expect(page.locator("#p6-attribution")).to_contain_text("Roads: own.geojson")
    page.locator("#p6-road-file").set_input_files(
        {"name": "bad.geojson", "mimeType": "application/json", "buffer": b"not json"})
    expect(status).to_contain_text("Could not parse road GeoJSON")

    # Grid, keyboard and pointer edits must all survive each other and reach the shapes.
    page.get_by_role("button", name="Stops", exact=True).first.click()
    page.locator(".grid td button[title=C2]").click()
    page.locator("#cellInput").fill("52.105")
    page.locator("#editor").get_by_role("button", name="Apply & validate").click()
    marker = page.locator('[data-stop-id="002"]')
    marker.focus()
    for _ in range(3):
        page.keyboard.press("ArrowUp")
        expect(marker).to_be_focused()
    page.locator('[data-stop-id="004"] circle').last.scroll_into_view_if_needed()
    box = page.locator('[data-stop-id="004"] circle').last.bounding_box()
    x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x - 20, y + 15, steps=4)
    page.mouse.up()
    edited, files, _ = shapes_feed(page, engine, "network-edited", out)
    stops = {row[0]: row[2:4] for row in files["stops.txt"][1:]}
    check(float(stops["001"][0]) == 52.105, f"The grid edit was lost: {stops['001']}")
    check(float(stops["002"][0]) == 52.1106, f"Three key presses did not move stop 002: {stops['002']}")
    check(stops["004"] != ["52.1300", "21.1300"], "Dragging did not move stop 004")
    for _ in range(5):
        page.get_by_role("button", name="Undo", exact=True).first.click()
    _, files, _ = shapes_feed(page, engine, "network-undone", out)
    original = tables(roads)
    check(files["stops.txt"] == original["stops.txt"], "Builder Undo did not restore the stops")
    print("PASS edits: grid, keyboard and drag edits are all kept, exported and undone")

    # Tabs work with arrow keys. Nothing is wider than the window.
    page.locator("#p6-tab-stops").click()
    # Fonts differ between systems, so check with a wide one.
    wide_font = page.add_style_tag(content="* { font-family: Verdana, 'DejaVu Sans', sans-serif !important }")
    for tab in ("order", "speeds", "shapes", "stops"):
        page.keyboard.press("ArrowRight")
        expect(page.locator(f"#p6-tab-{tab}")).to_be_focused()
        for width in (1280, 820, 390, 320):
            page.set_viewport_size({"width": width, "height": 900})
            no_overflow(page)
            wide = page.evaluate("""() => { const dock = document.querySelector('#p6-dock').getBoundingClientRect();
              return [...document.querySelectorAll('#p6-dock button, #p6-dock input, #p6-dock select, #p6-dock label')]
                .filter(e => { const r = e.getBoundingClientRect(); return r.width > 1 && r.right > dock.right + 1; })
                .map(e => e.id || e.textContent); }""")
            check(not wide, f"Map controls are cut off ({tab}, {width}px): {wide}")
        page.set_viewport_size(size)
    wide_font.evaluate("style => style.remove()")
    page.locator("#p6-tab-order").click()
    page.locator('#p6-panel [aria-label="Move Alpha down"]').first.focus()
    page.keyboard.press("Enter")
    check(page.evaluate("document.querySelector('#p6-panel').contains(document.activeElement)"),
          "Focus was lost after moving a row")
    page.locator("#p6-dock").screenshot(path=out / "map.png")

    # Another workbook must not inherit roads, labels or the shapes setting.
    open_editor(page, BUILDER / "Example.xlsx")
    expect(bar).to_be_hidden()
    expect(page.locator("#p6-include-shapes")).not_to_be_checked()
    expect(page.locator("#p6-attribution")).to_be_hidden()
    expect(badge).to_contain_text("not road-routed")
    page.locator("#p6-tab-shapes").click()
    expect(page.locator("#p6-load-sample-bundle")).to_have_count(0)
    print("PASS map controls: arrow keys, 320 to 1280 px, and a clean start for another workbook")
    return {"network-roads": roads, "network-edited": edited}


def load_module(path: Path):
    spec = importlib.util.spec_from_file_location(path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def step_layout(page: Page, step: str) -> None:
    size = page.viewport_size
    wide_font = page.add_style_tag(content="* { font-family: Verdana, 'DejaVu Sans', sans-serif !important }")
    for width in (1280, 820, 390, 320):
        page.set_viewport_size({"width": width, "height": 900})
        no_overflow(page)
        cut = page.evaluate("""() => { const box = document.querySelector('#pdf-review').getBoundingClientRect();
          return [...document.querySelectorAll('#pdf-review :is(button, input, select, label)')].filter(e => !e.closest('.pdf-scroll'))
            .filter(e => { const r = e.getBoundingClientRect(); return r.width > 1 && (r.right > box.right + 1 || r.left < box.left - 1); })
            .map(e => e.textContent || e.dataset.key); }""")
        check(not cut, f"PDF import, {step}, {width}px: controls are cut off: {cut}")
    wide_font.evaluate("style => style.remove()")
    page.set_viewport_size(size)


def pdf_import(page: Page, engine, out: Path) -> dict[str, bytes]:
    folder = out / "pdf"
    folder.mkdir()
    files = {}
    for name, data in load_module(OFFLINE / "make_pdf_samples.py").samples().items():
        files[name] = folder / f"{name}.pdf"
        files[name].write_bytes(data)
    title, notice, review = page.locator("#pdf-title"), page.locator("#notice"), page.locator("#pdf-review")

    def press(name: str) -> None:
        review.get_by_role("button", name=name, exact=True).first.click()

    def cells() -> list[list[str]]:
        rows = page.locator(".pdf-grid tbody tr")
        return [[box.input_value() for box in rows.nth(i).locator("input").all()] for i in range(rows.count())]

    for name, reason in PDF_REFUSALS.items():
        page.locator("#pdf-picker").set_input_files(files[name])
        expect(notice).to_contain_text(f"No usable timetable in {name}.pdf" if name in ("scan", "minutes", "too-much-text") else "PDF import failed")
        expect(page.locator("body")).to_contain_text(reason)
        expect(page.get_by_role("button", name="Check times")).to_have_count(0)
    print("PASS refused PDFs: scan, minutes only, too much text, password and damaged file, each with its reason")

    page.locator("#pdf-picker").set_input_files(files["timetable"])
    expect(title).to_contain_text("Choose timetables")
    expect(title).to_be_focused()
    expect(page.locator(".pdf-tables li")).to_have_count(2)
    step_layout(page, "choose")
    # The whole choice works from the keyboard.
    for _ in range(3):
        page.keyboard.press("Tab")
        if page.evaluate("document.activeElement.type") == "checkbox":
            break
    page.keyboard.press("Space")
    expect(page.locator('[data-key="table 1.0"]')).to_be_focused()
    press("Check times")
    expect(title).to_be_focused()
    check(cells() == [
        ["Testilä matkakeskus", "06:05", "", "09:30", "23:40"], ["Järvelä", "I", "I", "I", "I"],
        ["Äänekylä", "06:20", "07:40", "09:45", "23:55"], ["Yötie th", "06:45", "08:05", "10:10", "00:20"],
    ], f"The PDF was read wrongly: {cells()}")
    go_on = review.get_by_role("button", name="Add details")
    issues = page.locator("#pdf-issues")
    expect(issues).to_contain_text("To check: 4")
    expect(issues).to_contain_text("I = ohittaa pysähtymättä")
    expect(issues).to_contain_text("T = ajetaan tarvittaessa")
    expect(issues).to_contain_text("“1)” at Trip 03. The PDF says: “1) = ei ajeta juhlapyhinä”")
    expect(issues).to_contain_text("Trip 04, 23:55 then 00:20")
    step_layout(page, "check")
    page.locator("#pdf-review").screenshot(path=out / "pdf-check.png")

    # Every open question blocks the next step. A wrong value and a backwards time are reported, not repaired.
    for button in ("skip mark I", "skip blank", "night"):
        expect(go_on).to_be_disabled()
        page.locator(f'[data-key="{button}"]').click()
    expect(page.locator('[data-key="cell 3.3"]')).to_have_value("24:20")
    first = page.locator('[data-key="cell 2.0"]')
    first.fill("6.2")
    first.press("Tab")
    expect(issues).to_contain_text("a value that is not a time")
    first.fill("5.20")
    first.press("Tab")
    expect(issues).to_contain_text("Time goes backwards in 1 place")
    expect(issues).to_contain_text("05:20 comes after 06:05")
    press("Undo")
    press("Undo")
    expect(first).to_have_value("06:20")
    expect(go_on).to_be_disabled()
    page.locator('[data-key="notes"]').click()
    expect(issues).to_contain_text("Nothing left to confirm")
    go_on.click()

    # Days and dates come from the PDF but need confirmation. Nothing else is filled in.
    for label in ("Agency ID", "Agency name", "Website", "Time zone", "Line ID"):
        expect(review.get_by_label(label, exact=True)).to_have_value("")
    opened = review.get_by_role("button", name="Open in the editor")
    expect(opened).to_be_disabled()
    expect(review).to_contain_text("Trips marked “M-P+”")
    expect(review).to_contain_text("+ = ajetaan 12.8. - 30.9.2026")
    step_layout(page, "details")
    details = folder / "details.xlsx"
    download(page, "Download details file", details)
    book = load_workbook(details)
    check(book.sheetnames == ["Agency", "Stops", "Routes", "Services", "Trips"], f"Details file: {book.sheetnames}")
    for column, value in enumerate(("TESTI", "Testiliikenne Oy", "https://example.com", "Europe/Helsinki"), 1):
        book["Agency"].cell(2, column, value)
    for row, place in enumerate((("0008", 61.5, 23.75), ("0029", 61.55, 23.8), ("0030", 61.6, 23.9), ("0031", 61.65, 24)), 2):
        for column, value in zip((2, 4, 5), place):
            book["Stops"].cell(row, column, value)
    book["Routes"]["A2"], book["Routes"]["B2"] = "R7", "07"
    for row in range(2, 6):
        book["Trips"].cell(row, 3, "R7")
    book.save(details)
    page.locator("#pdf-details-file").set_input_files(details)
    expect(notice).to_contain_text("4 stops matched")
    expect(review.get_by_label("Time zone", exact=True)).to_have_value("Europe/Helsinki")
    expect(opened).to_be_disabled()
    review.get_by_label("I compared the lines, days and dates").check()
    page.locator("#pdf-review").screenshot(path=out / "pdf-details.png")
    opened.click()
    expect(notice).to_contain_text("Opened the timetable from timetable.pdf")
    feed = export(page, engine, "pdf-feed", out)
    data = tables(feed)
    check(data["agency.txt"][1] == ["TESTI", "Testiliikenne Oy", "https://example.com", "Europe/Helsinki"], str(data["agency.txt"]))
    check([row[:2] for row in data["stops.txt"][1:]] == [["0008", "Testilä matkakeskus"], ["0029", "Järvelä"],
                                                         ["0030", "Äänekylä"], ["0031", "Yötie th"]], str(data["stops.txt"]))
    calendar = {row[0]: ("".join(row[1:8]), row[8], row[9]) for row in data["calendar.txt"][1:]}
    trips: dict[str, list] = {}
    for route, service, trip in data["trips.txt"][1:]:
        check(route == "R7", f"Wrong line {route}")
        trips.setdefault(service, []).append([row[1] for row in data["stop_times.txt"][1:] if row[0] == trip])
    check({k: (*calendar[k], trips[k]) for k in calendar} == PDF_TRIPS, f"PDF trips are wrong: {calendar} {trips}")
    print("PASS PDF timetable: every question resolved, details added in Excel, and the feed has the expected trips")

    # Both directions together, then placed on the map, with temporary IDs instead of a stop list.
    page.locator("#pdf-picker").set_input_files(files["timetable"])
    page.locator('[data-key="table 1.0"]').check()
    page.locator('[data-key="table 2.0"]').check()
    press("Check times")
    expect(page.locator(".pdf-grid tbody tr")).to_have_count(7)
    for button in ("skip mark I", "skip blank", "night", "notes"):
        page.locator(f'[data-key="{button}"]').click()
    go_on.click()
    review.get_by_label("Line ID", exact=True).fill("7")
    press("Create temporary IDs where empty")
    review.get_by_label("I compared the lines, days and dates").check()
    opened.click()
    expect(page.locator("#app")).to_contain_text("blocking errors")
    expect(page.get_by_role("button", name="Download GTFS ZIP")).to_be_disabled()
    if page.locator("#p6-dock-host").is_hidden():
        page.locator("#p6-aside-open").click()
    page.locator("#p6-tab-stops").click()
    expect(page.locator("#p6-tab-stops")).to_contain_text("(4)")
    expect(page.locator('[data-stop-card="TMP01"]')).to_contain_text("Testilä matkakeskus")
    print("PASS PDF without a stop list: export stays blocked, and the map lists the stops to place")

    # Leaving keeps nothing behind, and Excel import still works.
    page.locator("#pdf-picker").set_input_files(files["timetable"])
    expect(title).to_contain_text("Choose timetables")
    press("Cancel")
    expect(review).to_have_count(0)
    expect(page.locator("#p6-dock")).to_be_visible()
    import_workbook(page, BUILDER / "Example.xlsx")
    blocked = page.evaluate("""() => new Promise(done => {
      const url = URL.createObjectURL(new Blob(["fetch('https://example.com/').then(() => postMessage('sent'), () => postMessage('blocked'))"]));
      new Worker(url).onmessage = e => done(e.data); })""")
    check(blocked == "blocked", "A worker could reach the network")
    return {"pdf-feed": feed}


def rejected_file(page: Page, out: Path) -> None:
    bad = out / "not-a-workbook.xlsx"
    bad.write_bytes(b"This is not an Excel workbook.")
    page.locator("#picker").set_input_files(bad)
    expect(page.locator("#notice")).to_contain_text("Import failed.")
    print("PASS rejected file: a damaged workbook gives an error message")


def no_overflow(page: Page) -> None:
    width, limit = page.evaluate("[document.documentElement.scrollWidth, document.documentElement.clientWidth]")
    check(width <= limit, f"The page is {width}px wide in a {limit}px window")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--url", help="Test this hosted copy instead of the local file.")
    parser.add_argument("--channel", default="chrome", help="Installed browser, for example chrome or msedge.")
    parser.add_argument("--out-dir", type=Path, default=ROOT / "out" / "offline-qa", help="New or empty directory.")
    parser.add_argument("--validator-jar", type=Path, help="MobilityData GTFS Validator CLI jar.")
    parser.add_argument("--java", default=shutil.which("java") or "java", help="Java 17+ executable.")
    args = parser.parse_args()

    import engine

    out = args.out_dir.resolve()
    check(not out.exists() or not any(out.iterdir()), f"{out} is not empty; choose a new directory")
    if args.validator_jar:
        check(sha256(args.validator_jar.read_bytes()) == VALIDATOR_SHA256, "Unexpected validator jar")
    out.mkdir(parents=True, exist_ok=True)

    source = (OFFLINE / "index.html").read_bytes()
    server, url = (None, args.url) if args.url else serve(source)
    feeds, requests, problems = {}, [], []
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel=args.channel)
            version = browser.version
            for label, size in {"desktop": (1280, 900), "mobile": (390, 844)}.items():
                context = browser.new_context(viewport={"width": size[0], "height": size[1]}, accept_downloads=True)
                page = context.new_page()
                page.on("request", lambda r: requests.append(r.url))
                page.on("pageerror", lambda e: problems.append(str(e)))
                page.on("console", lambda m: problems.append(m.text) if m.type == "error" else None)
                page.on("dialog", lambda d: d.accept())
                response = page.goto(url, wait_until="networkidle")
                served = context.request.get(url).body()  # Chrome may already have dropped the page's own copy.
                check(response.status == 200 and served == source, f"{url} does not serve index.html")
                policy = response.headers.get("content-security-policy")
                check(policy == CSP, f"Unexpected Content-Security-Policy: {policy}")
                context.set_offline(True)
                folder = out / label
                folder.mkdir()
                feeds[label] = {"guided-demo": guided_demo(page, folder)}
                no_overflow(page)
                feeds[label]["demo"] = imported_demo(page, engine, folder)
                workbook = carrier_workbook(folder)
                mapping_layout(page, workbook, folder)
                keyboard(page, workbook)
                feeds[label]["carrier-feed"] = carrier(page, engine, workbook, folder)
                feeds[label].update(map_editor(page, engine, folder))
                feeds[label].update(pdf_import(page, engine, folder))
                problems[:] = [p for p in problems if "https://example.com/" not in p]  # The blocked test request above.
                no_overflow(page)
                page.screenshot(path=folder / "carrier.png", full_page=True)
                rejected_file(page, folder)
                check(not page.evaluate("document.cookie.length + localStorage.length + sessionStorage.length"),
                      "The page stored data in the browser")
                context.close()
            browser.close()
    finally:
        if server:
            server.shutdown()
    remote = [u for u in requests if u != url and not u.startswith(("blob:", "data:"))]
    check(not remote, f"The page requested other addresses: {remote}")
    check(not problems, f"Browser errors: {problems}")
    for name in feeds["desktop"].keys() - {"network-edited"}:  # A drag covers other distances on a smaller map.
        check(feeds["desktop"][name] == feeds["mobile"][name], f"{name}: desktop and mobile exports differ")
    print("PASS local only: one page request, then everything ran with the network off")

    results = {}
    for name, data in feeds["desktop"].items():
        results[name] = {"sha256": sha256(data)}
        if args.validator_jar:
            results[name]["validator"] = validate(
                name, out / "desktop" / f"{name}.zip", args.validator_jar.resolve(), args.java, out / f"{name}-validator")
    if not args.validator_jar:
        print("NOT RUN validator: pass --validator-jar to run it")
    manifest = {"url": url, "page_sha256": sha256(source), "browser": f"{args.channel} {version}", "feeds": results}
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {out / 'manifest.json'}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (QAError, AssertionError) as exc:
        print(f"FAIL {exc}", file=sys.stderr)
        raise SystemExit(1)
