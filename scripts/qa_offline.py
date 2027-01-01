"""Browser QA for the single-file GTFS Builder (builder/offline/index.html).

Loads the page in Chrome under the documented Content-Security-Policy, switches the network off,
then fixes and exports the Demo sample and maps a synthetic Polish workbook. It also checks the
mapping layout at six widths, works through it by keyboard, and edits, routes and exports the
Network sample on the map. Exported feeds must
match the Python engine. Writes the downloads, screenshots and ``manifest.json``.

    uv run --with playwright==1.64.0 python scripts/qa_offline.py --out-dir out/offline-qa
    uv run --with playwright==1.64.0 python scripts/qa_offline.py --url https://host/builder/

It also imports a synthetic Finnish PDF timetable, resolves every open question, adds details
and exports it, and checks that scans and other unsupported PDFs are refused. Stops of a PDF and of
a workbook are matched to a synthetic GTFS feed. A second synthetic feed is updated with a workbook,
and the result is compared with the original by separate Python code for every service day. A third
feed gets a new stop; the ZIP, the change report and the before and after views must agree. In a
fourth feed the route editor changes stops, the way and times along synthetic roads.

Uses synthetic files only. Any failed check exits non-zero.
"""

from __future__ import annotations

import argparse
import csv
import datetime
import importlib.util
import io
import json
import re
import shutil
import sys
import threading
import zipfile
from collections import Counter, defaultdict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from openpyxl import Workbook, load_workbook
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
# Both directions of the PDF. Each printed name stands for two stops, one on each side of the road.
MATCHED_PDF_TRIPS = [["0008", "0029", "0031"]] * 4 + [["0032", "0030", "0009"]] * 2
# An invented Finnish workbook. TMP IDs count as empty; 900 is the user's own ID and must survive.
MATCH_BOOK = {
    "Agency": [["agency_id", "agency_name", "agency_url", "agency_timezone"],
               ["T", "Testiliikenne Oy", "https://example.com", "Europe/Helsinki"]],
    "Stops": [["stop_id", "stop_name", "stop_lat", "stop_lon"], ["TMP01", "Linja-autoasema B", "", ""],
              ["TMP02", "Tori C", "", ""], ["0300", "Satama", "", ""], ["900", "Äijälä", "61.7000", "23.2000"]],
    "Routes": [["route_id", "route_short_name", "route_type"], ["R8", "8", "3"]],
    "Service dates": [["service_id", "date"], ["S", "20270108"]],
    "Times": [["Stop ID", "Stop", "Trip 01", "Trip 02"], ["TMP01", "Linja-autoasema B", "08:00", "09:00"],
              ["TMP02", "Tori C", "08:05", "09:05"], ["0300", "Satama", "08:10", "09:10"],
              ["900", "Äijälä", "08:15", "09:15"]],
}
# Update of line 5 on two dates of a shared service: a normal Thursday and an added Saturday.
UPDATE_BOOK = {
    "Agency": MATCH_BOOK["Agency"],
    "Stops": [["stop_id", "stop_name", "stop_lat", "stop_lon"], ["0301", "Satamatie", "61.70", "23.10"],
              ["0303", "Koulu, piha", "61.72", "23.12"], ["0304", "Äijälä", "61.73", "23.13"]],
    "Routes": [["route_id", "route_short_name", "route_type"], ["X5", "5", "3"]],
    "Service dates": [["service_id", "date"], ["UUSI", "20270107"], ["UUSI", "20270109"]],
    "Times": [["Stop ID", "Stop", *(f"Trip {i:02d}" for i in range(1, 7))],
              ["0301", "Satamatie", "06:05", "07:00", "08:00", "09:00", "12:05", "23:50"],
              ["0303", "Koulu, piha", "06:14", "07:09", "08:09", "09:12", "12:14", "23:59"],
              ["0304", "Äijälä", "06:20", "07:15", "08:15", "09:20", "12:20", "24:05"]],
}
# First departure times of line 5 towards Äijälä, worked out by hand.
UPDATE_BEFORE = ["06:00", "07:00", "08:00", "10:00", "12:00", "12:10", "23:50"]
UPDATE_AFTER = ["06:05", "07:00", "08:00", "09:00", "12:05", "12:10", "23:50"]
# The same timetable with a new stop between Koulu and Äijälä, 200 m beside the road.
NEW_STOP = ["0310", "Uusi ranta", "61.725", "23.130"]
NEW_STOP_TIMES = ["06:17", "07:12", "08:12", "09:16", "12:17", "24:02"]
NEW_STOP_BOOK = {
    **UPDATE_BOOK,
    "Stops": [*UPDATE_BOOK["Stops"][:3], NEW_STOP, UPDATE_BOOK["Stops"][3]],
    "Times": [*UPDATE_BOOK["Times"][:3], [*NEW_STOP[:2], *NEW_STOP_TIMES], UPDATE_BOOK["Times"][3]],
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
# What a person can see of a straight way to a new stop: dots outside every marker, the ring and the caption.
CONNECTOR = """() => {
  const map = document.querySelector('.update-mapbox svg.update-map'), at = e => e.getBoundingClientRect(), frame = at(map);
  const hit = (a, b) => a.left < b.right - .5 && b.left < a.right - .5 && a.top < b.bottom - .5 && b.top < a.bottom - .5;
  const markers = [...map.querySelectorAll('.stop')], texts = [...map.querySelectorAll('text')], scale = map.viewBox.baseVal.width / frame.width;
  let dots = 0;
  for (const line of map.querySelectorAll('.straight')) for (let d = 0; d <= line.getTotalLength(); d += 8.1) {
    const p = line.getPointAtLength(d), x = frame.left + p.x / scale, y = frame.top + p.y / scale;
    if (x > frame.left && x < frame.right && y > frame.top && y < frame.bottom && !markers.some(m => { const r = at(m); return Math.hypot(x - (r.left + r.right) / 2, y - (r.top + r.bottom) / 2) < r.width / 2 + 2; })) dots++;
  }
  const rings = [...map.querySelectorAll('.ring:not(.under)')], stop = at(map.querySelector('.stop.new')), notes = texts.filter(t => t.textContent.includes('straight line, not a road'));
  return { dots, rings: rings.length, ring: rings.length ? at(rings[0]).width - stop.width : 0, notes: notes.length,
    bad: texts.filter((a, i) => at(a).left < frame.left || at(a).right > frame.right || at(a).top < frame.top || at(a).bottom > frame.bottom
      || texts.slice(i + 1).some(b => hit(at(a), at(b))) || [...markers, ...rings].some(m => hit(at(a), at(m)))).map(t => t.textContent) };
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


def step_layout(page: Page, step: str, panel: str = "#pdf-review") -> None:
    size = page.viewport_size
    wide_font = page.add_style_tag(content="* { font-family: Verdana, 'DejaVu Sans', sans-serif !important }")
    for width in (1280, 820, 390, 320):
        page.set_viewport_size({"width": width, "height": 900})
        no_overflow(page)
        cut = page.evaluate("""panel => { const root = document.querySelector(panel), box = root.getBoundingClientRect();
          return [...root.querySelectorAll('button, input, select, label')].filter(e => !e.closest('.pdf-scroll'))
            .filter(e => { const r = e.getBoundingClientRect(); return r.width > 1 && (r.right > box.right + 1 || r.left < box.left - 1); })
            .map(e => e.textContent || e.dataset.key); }""", panel)
        check(not cut, f"{panel}, {step}, {width}px: controls are cut off: {cut}")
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


def stop_matching(page: Page, engine, out: Path) -> dict[str, bytes]:
    folder = out / "match"
    folder.mkdir()
    sample = load_module(OFFLINE / "make_gtfs_sample.py")
    feed = folder / "feed.zip"
    feed.write_bytes(sample.feed())
    review, notice, pdf = page.locator("#match-review"), page.locator("#notice"), page.locator("#pdf-review")

    def card(name: str):
        return page.locator(f'.match-card[data-stop="{name}"]')

    def option(name: str, stop: str):
        return card(name).locator(".match-option", has_text=f"{stop} ·").locator("input")

    def current() -> dict:
        return json.loads(page.evaluate("() => JSON.stringify(current)"))

    # Excel: conflicts, protected values, undo and a second import.
    book = Workbook()
    book.remove(book.active)
    for name, rows in MATCH_BOOK.items():
        sheet = book.create_sheet(name)
        for row in rows:
            sheet.append(row)
    source = folder / "matkat.xlsx"
    book.save(source)
    import_workbook(page, source)
    before = current()
    page.locator("#match-open").click()
    expect(page.locator("#match-title")).to_be_focused()

    stops = sample.files()["stops.txt"]
    for name, data, reason in (("empty.zip", b"PK\x05\x06" + bytes(18), "no stops.txt"), ("cut.zip", feed.read_bytes()[:900], "not a complete ZIP"),
                               ("latin.txt", stops.replace("\ufeff", "").encode("latin-1", "replace"), "not UTF-8"), ("photo.zip", b"GIF89a", "Choose a GTFS .zip")):
        page.locator("#match-file").set_input_files({"name": name, "mimeType": "application/octet-stream", "buffer": data})
        expect(review.get_by_role("alert")).to_contain_text(reason)
        expect(page.locator(".match-card")).to_have_count(0)

    # Names alone: nothing is chosen, and platforms cannot be chosen together.
    page.locator("#match-file").set_input_files({"name": "stops.txt", "mimeType": "text/plain", "buffer": stops.encode()})
    expect(card("Tori C")).to_be_visible()
    expect(card("Linja-autoasema B").locator(".match-tag")).to_have_text("Not matched")
    expect(page.locator('[data-key="unique"]')).to_have_count(0)

    page.locator("#match-file").set_input_files(feed)
    expect(notice).to_contain_text("2 matched, 2 for you to decide")
    page.locator('details[data-group="sure"] > summary').click()
    expect(option("Linja-autoasema B", "0101")).to_be_checked()
    expect(option("Satama", "0300")).to_be_checked()
    expect(card("Tori C")).to_contain_text("A stop with this name exists, but the line does not use it")
    expect(card("Tori C").locator(".match-option").first).to_contain_text("0202 · Tori E")
    expect(card("Tori C").locator(".match-option").first).to_contain_text("2 of 2 times agree")
    expect(option("Tori C", "0201")).not_to_be_checked()
    expect(card("Äijälä")).to_contain_text("another ID, 900")
    expect(card("Äijälä").locator(".match-tag")).to_have_text("Not matched")
    step_layout(page, "match", "#match-review")
    small = page.evaluate("""() => [...document.querySelectorAll('#match-review :is(button, select, summary, label)')]
      .filter(e => { const r = e.getBoundingClientRect(); return r.height > 0 && r.height < 24; }).map(e => e.textContent)""")
    check(not small, f"Controls are too small to touch: {small}")
    review.screenshot(path=out / "match.png")
    page.locator('[data-key="apply"]').click()
    after = current()
    check(after["Stops"][1:] == [["0101", "Linja-autoasema B", "61.7000", "23.1000"], ["TMP02", "Tori C", "", ""],
                                 ["0300", "Satama", "61.7200", "23.1200"], ["900", "Äijälä", "61.7000", "23.2000"]], f"Stops: {after['Stops']}")
    check([row[0] for row in after["Times"][1:]] == ["0101", "TMP02", "0300", "900"], "Times lost a stop reference")
    check([row[1:] for row in after["Times"]] == [row[1:] for row in before["Times"]], "Matching changed names or times")
    check({k: v for k, v in after.items() if k not in ("Stops", "Times")} == {k: v for k, v in before.items() if k not in ("Stops", "Times")}, "Matching changed another sheet")
    expect(page.get_by_role("button", name="Download GTFS ZIP")).to_be_disabled()
    page.get_by_role("button", name="Undo", exact=True).first.click()
    check(current() == before, "Undo did not restore the workbook")

    # The same feed is still loaded. Choose by keyboard, by search, and see a double choice refused.
    page.locator("#match-open").click()
    option("Tori C", "0202").focus()
    page.keyboard.press("Space")
    expect(option("Tori C", "0202")).to_be_focused()
    card("Äijälä").locator("summary").click()
    card("Äijälä").get_by_role("searchbox").fill("tori e")
    card("Äijälä").get_by_role("button", name="0202 · Tori E").click()
    expect(review.get_by_role("alert")).to_contain_text("Stop 0202 is chosen for “Tori C” and “Äijälä”")
    expect(page.locator('[data-key="apply"]')).to_be_disabled()
    card("Äijälä").get_by_text("Keep the current values").click()
    page.locator('[data-key="names"]').check()
    page.locator('[data-key="apply"]').click()
    result = export(page, engine, "matched-excel", out)
    data = tables(result)
    check([row[:2] for row in data["stops.txt"][1:]] == [["0101", "Linja-autoasema B"], ["0202", "Tori E"], ["0300", "Satama"], ["900", "Äijälä"]], str(data["stops.txt"]))
    import_workbook(page, out / "matched-excel-edited.xlsx")
    page.locator("#match-open").click()
    expect(notice).to_contain_text("3 already correct")
    expect(page.locator('[data-key="apply"]')).to_be_disabled()
    page.get_by_role("button", name="Back without changes").click()
    expect(page.locator("#match-review")).to_have_count(0)
    print("PASS stop matching for Excel: a stale platform is a conflict, own IDs survive, undo and second import work")

    # PDF with both directions: one printed name becomes two stops, with the right one in each direction.
    page.locator("#pdf-picker").set_input_files(out / "pdf" / "timetable.pdf")
    page.locator('[data-key="table 1.0"]').check()
    page.locator('[data-key="table 2.0"]').check()
    pdf.get_by_role("button", name="Check times").click()
    page.locator('[data-key="droprow 1"]').click()  # Järvelä, where no trip stops.
    for button in ("skip blank", "night", "notes"):
        page.locator(f'[data-key="{button}"]').click()
    pdf.get_by_role("button", name="Add details").click()
    for label, value in (("Agency ID", "T"), ("Agency name", "Testiliikenne Oy"), ("Website", "https://example.com"), ("Time zone", "Europe/Helsinki")):
        pdf.get_by_label(label, exact=True).fill(value)
    pdf.get_by_role("button", name="Match stops to a GTFS feed").click()
    expect(review).to_contain_text("Choose the line to check stop order and times")
    expect(page.locator(".match-tag.yes")).to_have_count(0)
    review.get_by_label("Line in the feed for this timetable").select_option(label="7 · Testilä - Yötie [L7]")
    expect(notice).to_contain_text("3 matched, 0 for you to decide")
    page.locator('[data-key="apply"]').click()
    expect(pdf.get_by_label("Stop ID for Äänekylä (2)", exact=True)).to_have_value("0030")
    pdf.get_by_role("button", name="Undo matching").click()

    # The same by hand: separate the rows, leave one open, and keep it empty.
    pdf.get_by_role("button", name="Match stops to a GTFS feed").click()
    review.get_by_label("Line in the feed for this timetable").select_option(label="7 · Testilä - Yötie [L7]")
    expect(notice).to_contain_text("3 matched")
    if not card("Äänekylä").is_visible():
        page.locator('details[data-group="sure"] > summary').click()
    card("Yötie th").get_by_text("Leave empty for now").click()
    card("Äänekylä").get_by_role("button", name="Choose for each of the 2 rows").click()
    row = lambda n: page.locator(f'.match-card[data-stop="Äänekylä"][data-row="{n}"]')  # noqa: E731
    expect(row(1).locator(".match-option", has_text="0029 ·").locator("input")).to_be_checked()
    expect(row(4).locator(".match-option", has_text="0030 ·").locator("input")).to_be_checked()
    expect(row(4)).to_contain_text("Times: 07:35, 15:35")
    expect(card("Yötie th").locator(".match-tag")).to_have_text("Not matched")  # The decision above was kept.
    row(1).get_by_text("Leave empty for now").click()
    page.locator('[data-key="apply"]').click()
    expect(pdf.get_by_label("Stop ID for Äänekylä", exact=True)).to_have_value("")
    expect(pdf.get_by_label("Stop ID for Äänekylä (2)", exact=True)).to_have_value("0030")
    pdf.get_by_role("button", name="Undo matching").click()
    expect(pdf.get_by_label("Stop ID for Äänekylä", exact=True)).to_have_value("")
    expect(pdf.get_by_label("Stop ID for Äänekylä (2)", exact=True)).to_have_count(0)
    pdf.get_by_role("button", name="Match stops to a GTFS feed").click()
    review.get_by_label("Line in the feed for this timetable").select_option(label="7 · Testilä - Yötie [L7]")
    page.locator('[data-key="apply"]').click()
    pdf.get_by_label("Line ID", exact=True).fill("7")
    pdf.get_by_label("Line number for passengers", exact=True).fill("7")
    pdf.get_by_label("I compared the lines, days and dates").check()
    pdf.get_by_role("button", name="Open in the editor").click()
    both = export(page, engine, "matched-pdf", out)
    data = tables(both)
    served: dict[str, list] = {}
    for trip, _, _, stop, _ in data["stop_times.txt"][1:]:
        served.setdefault(trip, []).append(stop)
    check([served[t] for t in sorted(served)] == [[s for s in want if (s, t) != ("0008", "trip_02")] for t, want in zip(sorted(served), MATCHED_PDF_TRIPS)],
          f"Wrong stops: {served}")
    if page.locator("#p6-dock-host").is_hidden():
        page.locator("#p6-aside-open").click()
    expect(page.locator(".p6-stop-marker")).to_have_count(6)
    # The same split in an open workbook adds one Stops row for each second stop, and Undo removes them.
    joined = load_workbook(out / "matched-pdf-edited.xlsx")
    for i in range(joined["Stops"].max_row, 1, -1):
        if joined["Stops"].cell(i, 1).value in ("0009", "0030", "0032"):
            joined["Stops"].delete_rows(i)
        else:
            joined["Stops"].cell(i, 1).value, joined["Stops"].cell(i, 3).value, joined["Stops"].cell(i, 4).value = f"TMP{i:02d}", None, None
    ids = {joined["Stops"].cell(i, 2).value: joined["Stops"].cell(i, 1).value for i in range(2, joined["Stops"].max_row + 1)}
    for i in range(2, joined["Times"].max_row + 1):
        joined["Times"].cell(i, 1).value = ids[joined["Times"].cell(i, 2).value]
    joined.save(folder / "joined.xlsx")
    import_workbook(page, folder / "joined.xlsx")
    before = current()
    page.locator("#match-open").click()
    expect(notice).to_contain_text("3 matched, 0 for you to decide")
    page.locator('[data-key="apply"]').click()
    after = current()
    check(sorted(row[0] for row in after["Stops"][1:]) == ["0008", "0009", "0029", "0030", "0031", "0032"], f"Split stops: {after['Stops']}")
    check([row[0] for row in after["Times"][1:]] == ["0008", "0029", "0031", "0032", "0030", "0009"], f"Split rows: {after['Times']}")
    check(tables(export(page, engine, "matched-split", out))["stop_times.txt"] == data["stop_times.txt"], "The split workbook exports other trips")
    page.get_by_role("button", name="Undo", exact=True).first.click()
    check(current() == before, "Undo did not remove the split stops")
    print("PASS stop matching for PDF: the line must be chosen, and each direction gets its own stop")
    return {"matched-excel": result, "matched-pdf": both}


def service_runs(data: bytes) -> dict[datetime.date, Counter]:
    """What runs on each day, read without any code of the page: route, headsign, direction and all stop times."""
    files, active = tables(data), defaultdict(set)

    def rows(name):
        header, *lines = files.get(name, [[]])
        return [dict(zip(header, line)) for line in lines]

    def day(text):
        return datetime.datetime.strptime(text, "%Y%m%d").date()

    for row in rows("calendar.txt"):
        date = day(row["start_date"])
        while date <= day(row["end_date"]):
            if row[date.strftime("%A").lower()] == "1":
                active[row["service_id"]].add(date)
            date += datetime.timedelta(1)
    for row in rows("calendar_dates.txt"):
        (active[row["service_id"]].add if row["exception_type"] == "1" else active[row["service_id"]].discard)(day(row["date"]))
    times = defaultdict(list)
    for row in rows("stop_times.txt"):
        times[row["trip_id"]].append((int(row["stop_sequence"]), row["stop_id"], row["arrival_time"], row["departure_time"]))
    runs = defaultdict(Counter)
    for trip in rows("trips.txt"):
        for date in active[trip["service_id"]]:
            runs[date][trip["route_id"], trip["trip_headsign"], trip["direction_id"], tuple(sorted(times[trip["trip_id"]]))] += 1
    return runs


def feed_update(page: Page, engine, out: Path) -> dict[str, bytes]:
    folder = out / "update"
    folder.mkdir()
    sample = load_module(OFFLINE / "make_gtfs_sample.py")
    source, base = sample.update_files(), folder / "liikenne.zip"
    base.write_bytes(sample.update_feed())
    review, notice, write = page.locator("#update-review"), page.locator("#notice"), page.locator('[data-key="write"]')

    def group(kind: str):
        return page.locator(f'.match-card[data-kind="{kind}"]')

    def choose(card) -> None:
        card.locator(".pdf-check input").check()

    book = Workbook()
    book.remove(book.active)
    for name, rows in UPDATE_BOOK.items():
        sheet = book.create_sheet(name)
        for row in rows:
            sheet.append(row)
    book.save(folder / "uusi.xlsx")
    import_workbook(page, folder / "uusi.xlsx")
    page.locator("#update-open").click()
    expect(page.locator("#update-title")).to_be_focused()
    for name, data, reason in (("cut.zip", base.read_bytes()[:700], "not a complete ZIP"),
                               ("plain.zip", sample.feed({k: v for k, v in source.items() if k != "calendar.txt" and k != "calendar_dates.txt"}), "neither calendar.txt")):
        page.locator("#update-file").set_input_files({"name": name, "mimeType": "application/zip", "buffer": data})
        expect(review.get_by_role("alert")).to_contain_text(reason)

    page.locator("#update-file").set_input_files(base)
    expect(notice).to_contain_text("1 changed, 1 new, 3 only in the feed, 3 unchanged, 1 unclear")
    expect(page.locator(".match-tag.yes")).to_have_count(0)
    expect(write).to_be_disabled()
    expect(group("changed")).to_contain_text("06:00 → 06:05 · Satamatie → Äijälä")
    expect(group("changed")).to_contain_text("On 18 other dates this trip stays as it is")
    expect(review).to_contain_text("Not compared: 2")
    step_layout(page, "update", "#update-review")

    # Approvals do not survive another choice of dates.
    page.locator('[data-key="approve all"]').click()
    expect(page.locator(".match-tag.yes")).to_have_count(2)
    page.locator('[data-key="scope more"]').check()
    expect(notice).to_contain_text("2 approvals were removed because the comparison changed")
    expect(group("changed")).to_contain_text("20 dates")
    expect(write).to_be_disabled()
    page.locator('[data-key="scope own"]').check()

    # The unclear departure needs a decision, by keyboard. Another trip then stays only in the feed.
    option = group("conflict").locator(".match-option", has_text="trip arki-720").locator("input")
    option.focus()
    page.keyboard.press("Space")
    expect(notice).to_contain_text("2 changed, 1 new, 2 only in the feed, 3 unchanged, 0 unclear")

    page.locator('[data-key="date"]').select_option(label="Sat 9 Jan 2027")
    expect(review.get_by_role("table", name="In the feed now")).to_have_count(0)
    day = review.get_by_role("group", name="Departures on Sat 9 Jan 2027")
    expect(day.locator("tbody tr")).to_have_count(8)
    expect(day.locator("tbody tr").first).to_contain_text("not approved")
    page.locator('[data-key="date"]').select_option("")

    # Removing needs its own approval and a second confirmation. "Approve all" does not include it.
    page.locator('[data-key="approve all"]').click()
    expect(page.locator(".match-tag.yes")).to_have_count(3)
    expect(write).to_be_enabled()
    choose(page.locator('.match-card[data-trip="arki-600"]'))
    expect(write).to_be_disabled()
    page.locator('[data-key="remove"]').check()
    expect(write).to_be_enabled()

    # A timetable that changes behind the screen makes every approval stale.
    page.evaluate("() => { current.Times[1][2] = '06:06'; }")
    write.click()
    expect(review.get_by_role("alert")).to_contain_text("The timetable has changed since the comparison")
    expect(page.locator(".match-tag.yes")).to_have_count(0)
    page.evaluate("() => { current.Times[1][2] = '06:05'; }")
    page.get_by_role("button", name="Back to the timetable").click()
    page.locator("#update-open").click()
    page.locator("#update-file").set_input_files(base)
    group("conflict").locator(".match-option", has_text="trip arki-720").locator("input").click()
    page.locator('[data-key="approve all"]').click()
    choose(page.locator('.match-card[data-trip="arki-600"]'))
    page.locator('[data-key="remove"]').check()
    result = download(page, "Save updated GTFS", out / "updated.zip")
    expect(page.locator("#update-done")).to_contain_text("exactly the approved changes")
    review.screenshot(path=out / "update.png")
    log = json.loads(download(page, "Save change report", out / "updated-report.json"))
    check([a["type"] for a in log["approved"]] == ["changed", "changed", "added", "missing"], f"Report: {log['approved']}")

    # Separate comparison of both feeds.
    before, after = service_runs(base.read_bytes()), service_runs(result)
    changed = sorted(d for d in before.keys() | after.keys() if before[d] != after[d])
    check(changed == [datetime.date(2027, 1, 7), datetime.date(2027, 1, 9)], f"Changed dates: {changed}")

    def starts(runs):
        return sorted(run[3][0][3][:5] for run in runs.elements() if run[0] == "L5" and run[2] == "0")

    for date in changed:
        check(starts(before[date]) == UPDATE_BEFORE and starts(after[date]) == UPDATE_AFTER, f"{date}: {starts(after[date])}")
        rest = [Counter({k: n for k, n in runs[date].items() if not (k[0] == "L5" and k[2] == "0")}) for runs in (before, after)]
        check(rest[0] == rest[1], f"{date}: another line or direction changed")
    with zipfile.ZipFile(io.BytesIO(result)) as archive:
        content = {name: archive.read(name).decode("utf-8") for name in archive.namelist()}
    check(list(content) == list(source), "The updated ZIP has other files")
    for name in source:
        if name in ("trips.txt", "stop_times.txt", "calendar.txt", "calendar_dates.txt"):
            lost = [line for line in source[name].splitlines() if line not in content[name].splitlines()]
            check(name in ("trips.txt", "stop_times.txt") or not lost, f"{name} lost rows: {lost}")
            check(all(line.split(",")[2 if name == "trips.txt" else 0].startswith("arki-") for line in lost), f"{name}: {lost}")
        else:
            check(content[name] == source[name], f"{name} changed")
    check("ARKI_u1" in content["calendar.txt"] and "ARKI_u2,20270109,1" in content["calendar_dates.txt"], "The new services are missing")
    print("PASS feed update: only approved changes on the chosen dates, shared services and other files untouched")

    # On all dates the trips are edited in place. A trip that another file refers to is protected.
    page.locator('[data-key="scope more"]').check()
    group("conflict").first.or_(group("changed").first).wait_for()
    choose(page.locator('.match-card[data-trip="arki-360"]'))
    whole = download(page, "Save updated GTFS", out / "updated-all.zip")
    with zipfile.ZipFile(io.BytesIO(whole)) as archive:
        check(all(archive.read(n).decode("utf-8") == source[n] for n in source if n != "stop_times.txt"), "An update on all dates changed another file")
    page.get_by_role("button", name="Back to the timetable").click()
    page.evaluate("() => { for (const row of current.Times) row.splice(4, 1); current.Times[0] = current.Times[0].map((v, i) => (i > 1 ? 'Trip 0' + (i - 1) : v)); refresh(); }")
    page.locator("#update-open").click()
    page.locator("#update-file").set_input_files(base)
    protected = page.locator('.match-card[data-trip="arki-480"]')
    expect(protected).to_contain_text("Other files refer to this trip (transfers.txt: 1)")
    expect(protected.locator(".pdf-check")).to_have_count(0)
    page.get_by_role("button", name="Back to the timetable").click()
    expect(review).to_have_count(0)
    print("PASS feed update: in place on all dates, stale approvals dropped, linked trips protected")
    return {"updated": result, "updated-all": whole}


def new_stops(page: Page, out: Path) -> dict[str, bytes]:
    folder = out / "new-stops"
    folder.mkdir()
    sample = load_module(OFFLINE / "make_gtfs_sample.py")
    source, base = sample.shaped_files(), folder / "liikenne.zip"
    base.write_bytes(sample.feed(source))
    review, notice, write = page.locator("#update-review"), page.locator("#notice"), page.locator('[data-key="write"]')

    def open_book(name: str, change: dict) -> None:
        book = Workbook()
        book.remove(book.active)
        for sheet_name, rows in {**NEW_STOP_BOOK, **change}.items():
            sheet = book.create_sheet(sheet_name)
            for row in rows:
                sheet.append(row)
        book.save(folder / name)
        import_workbook(page, folder / name)
        page.locator("#update-open").click()
        page.locator("#update-file").set_input_files(base)
        expect(page.locator("#update-new")).to_be_visible()

    # An ID that lost its zeros in Excel must not become a second stop.
    def renamed(rows):
        return [["301", *row[1:]] if row[0] == "0310" else row for row in rows]

    open_book("nollat.xlsx", {"Stops": renamed(NEW_STOP_BOOK["Stops"]), "Times": renamed(NEW_STOP_BOOK["Times"])})
    card = page.locator(".match-card[data-new]")
    expect(card).to_contain_text("The feed has the ID 0301 (Satamatie), which differs only in zeros")
    expect(card.locator("input")).to_have_count(0)
    page.get_by_role("button", name="Back to the timetable").click()

    # Nothing uses the stop until it is confirmed.
    open_book("uusi-pysakki.xlsx", {})
    expect(notice).to_contain_text("0 changed, 0 new, 0 only in the feed, 0 unchanged, 6 unclear")
    expect(write).to_be_disabled()
    expect(page.locator("#update-compare")).to_contain_text("All departures need a decision first")
    confirm = page.locator('[data-key="new 0310"]')
    confirm.focus()
    page.keyboard.press("Space")
    expect(confirm).to_be_focused()
    expect(notice).to_contain_text("4 changed, 1 new, 3 only in the feed, 0 unchanged, 1 unclear")
    expect(page.locator(".match-card[data-kind] .match-tag.yes")).to_have_count(0)
    expect(page.locator('.match-card[data-trip="arki-480"]')).to_contain_text("Other files refer to this trip")

    # Both versions in the timetable and on the map, first as proposed and then as approved.
    compare, grid = page.locator("#update-compare"), page.locator(".update-grid")
    row = grid.locator('tr[data-stop="0310"]')
    expect(row.locator("th")).to_contain_text("New stop")
    expect(row.locator("td").first).to_contain_text("New: 06:17")
    expect(grid.locator('tr[data-stop="0301"] td').first).to_contain_text("Before: 06:00 After: 06:05")
    expect(grid.locator('tr[data-stop="0302"] td').first).to_contain_text("estimate")
    expect(compare.locator('.update-map [data-stop="0310"].new')).to_have_count(1)
    expect(compare.locator('.seg.new[data-from="0303"][data-to="0310"]')).to_have_count(1)
    expect(compare.locator('.seg.new[data-from="0310"][data-to="0304"]')).to_have_count(1)
    expect(compare).to_contain_text("New segments: Koulu, piha → Uusi ranta; Uusi ranta → Äijälä")
    # The way to the stop is a straight connector and must look different from the shape of the feed.
    connector = compare.locator('.seg.new[data-from="0303"] .straight')
    expect(connector).to_have_count(1)
    # Out and back is one line. Drawn twice, the dots of one could fill the gaps of the other.
    expect(compare.locator(".seg[data-from] .straight")).to_have_count(1)
    solid = compare.locator('.seg.new[data-from="0303"] polyline:not(.straight)')
    dash = [part.evaluate("e => getComputedStyle(e).strokeDasharray") for part in (connector, solid)]
    check(dash[0] != "none" and dash[1] == "none", f"The connector looks like a road: {dash}")
    expect(compare.locator(".update-key")).to_contain_text("Straight line, not a road")
    expect(compare.locator(".update-facts")).to_contain_text("Straight line, not a road: Koulu, piha → Uusi ranta; Uusi ranta → Äijälä")
    page.locator('[data-key="map near"]').click()
    expect(page.locator('[data-key="map near"]')).to_be_focused()
    compare.screenshot(path=out / "compare.png")
    page.locator('[data-key="view approved"]').check()
    expect(row).to_have_count(0)
    expect(compare).to_contain_text("The route and the times stay as they are")
    page.locator('[data-key="approve all"]').click()
    expect(row.locator("td").first).to_contain_text("06:17")
    expect(grid.locator("thead th", has_text="08:00")).to_contain_text("cannot be applied")
    step_layout(page, "new stop", "#update-review")
    small = page.evaluate("""() => [...document.querySelectorAll('#update-review :is(button, select, summary, label)')]
      .filter(e => { const r = e.getBoundingClientRect(); return r.height > 0 && r.height < 24; }).map(e => e.textContent)""")
    check(not small, f"Controls are too small to touch: {small}")

    # Taking the confirmation back drops the approvals that needed the stop.
    confirm.uncheck()
    expect(notice).to_contain_text("4 approvals were removed because the comparison changed")
    expect(write).to_be_disabled()
    confirm.check()
    page.locator('[data-key="approve all"]').click()
    result = download(page, "Save updated GTFS", out / "new-stop.zip")
    expect(page.locator("#update-done")).to_contain_text("Added to stops.txt: Uusi ranta [0310]")
    review.screenshot(path=out / "new-stop.png")
    log = json.loads(download(page, "Save change report", out / "new-stop-report.json"))

    # A detour of 75 m is shorter than its marker on the whole route. It must still not pass for a road.
    page.get_by_role("button", name="Back to the timetable").click()
    short = [["0310", "Uusi ranta", "61.7252", "23.1276"] if r[0] == "0310" else r for r in NEW_STOP_BOOK["Stops"]]
    open_book("lyhyt.xlsx", {"Stops": short})
    page.locator('[data-key="new 0310"]').check()
    size = page.viewport_size
    for width in (1280, 390, 320):
        page.set_viewport_size({"width": width, "height": 844})
        for zoom, dots in (("whole", 0), ("near", 0), ("stop 0310", 5)):
            page.locator(f'[data-key="map {zoom}"]').click()
            page.locator(".update-mapbox").screenshot(path=out / f"one-detour-{width}-{zoom.replace(' ', '-')}.png")
            seen = page.evaluate(CONNECTOR)
            check(seen["rings"] == 1 and seen["ring"] >= 8 and seen["notes"] == 1 and not seen["bad"], f"{width}px, {zoom}: {seen}")
            check(seen["dots"] >= dots, f"{width}px, {zoom}: only {seen['dots']} dots of the straight line are visible")
    page.set_viewport_size(size)

    # Two detours far apart: both are marked on the whole route, and each has its own zoom, also by keyboard.
    page.get_by_role("button", name="Back to the timetable").click()
    second = ["0311", "Toinen ranta", "61.7053", "23.1070"]
    times = [second[0], second[1], "06:07", "07:02", "08:02", "09:02", "12:07", "23:52"]
    open_book("kaksi.xlsx", {"Stops": [short[0], second, *short[1:]],
                             "Times": [*NEW_STOP_BOOK["Times"][:2], times, *NEW_STOP_BOOK["Times"][2:]]})
    for stop in ("0310", "0311"):
        page.locator(f'[data-key="new {stop}"]').check()
    for width in (1280, 390, 320):
        page.set_viewport_size({"width": width, "height": 844})
        page.locator('[data-key="map whole"]').click()
        page.locator(".update-mapbox").screenshot(path=out / f"two-detours-{width}-whole.png")
        seen = page.evaluate(CONNECTOR)
        check(seen["rings"] == seen["notes"] == 2 and not seen["bad"], f"{width}px, two detours: {seen}")
        for stop in ("0310", "0311"):
            zoom = page.locator(f'[data-key="map stop {stop}"]')
            zoom.focus()
            page.keyboard.press("Enter")
            expect(zoom).to_be_focused()
            expect(zoom).to_have_attribute("aria-pressed", "true")
            page.locator(".update-mapbox").screenshot(path=out / f"two-detours-{width}-stop-{stop}.png")
            seen = page.evaluate(CONNECTOR)
            check(seen["dots"] >= 5 and seen["rings"] == seen["notes"] == 1 and not seen["bad"], f"{width}px, {stop}: {seen}")
            expect(page.locator(f'.update-map .stop.new[data-stop="{stop}"]')).to_have_count(1)
            box = zoom.bounding_box()
            check(box["height"] >= 24 and box["x"] >= 0 and box["x"] + box["width"] <= width, f"{width}px: the zoom button is {box}")
    page.set_viewport_size(size)

    # The ZIP and the report, read without any code of the page.
    with zipfile.ZipFile(io.BytesIO(result)) as archive:
        content = {name: archive.read(name).decode("utf-8") for name in archive.namelist()}
    check(content["stops.txt"] == source["stops.txt"] + "0310,Uusi ranta,61.725,23.130,\n", f"stops.txt: {content['stops.txt']}")
    check(content["shapes.txt"].startswith(source["shapes.txt"]), "An old shape changed")
    for name in ("agency.txt", "routes.txt", "transfers.txt", "feed_info.txt", "oma_tieto.txt"):
        check(content[name] == source[name], f"{name} changed")
    files = tables(result)

    def records(name):
        return [dict(zip(files[name][0], line)) for line in files[name][1:]]

    trips, points = {t["trip_id"]: t for t in records("trips.txt")}, defaultdict(list)
    for p in records("shapes.txt"):
        points[p["shape_id"]].append((float(p["shape_pt_lat"]), float(p["shape_pt_lon"])))
    check(sorted(points) == ["R5", "R5_u1"], f"Shapes: {sorted(points)}")
    rest = iter(points["R5_u1"])
    check(all(p in rest for p in points["R5"]) and (61.725, 23.13) in points["R5_u1"], "The new shape lost a point or misses the stop")
    before, after = service_runs(base.read_bytes()), service_runs(result)
    changed = sorted(d for d in before.keys() | after.keys() if before[d] != after[d])
    check(changed == [datetime.date(2027, 1, 7), datetime.date(2027, 1, 9)], f"Changed dates: {changed}")
    for date in changed:
        served = sorted(next(x[2][:5] for x in run[3] if x[1] == "0310") for run in after[date] if any(x[1] == "0310" for x in run[3]))
        check(served == ["06:17", "07:12", "09:16", "24:02"], f"{date}: the new stop is served at {served}")
        others = [Counter({k: n for k, n in runs[date].items() if k[0] != "L5" or k[2] != "0"}) for runs in (before, after)]
        check(others[0] == others[1], f"{date}: another line or direction changed")
    times = defaultdict(list)
    for t in records("stop_times.txt"):
        times[t["trip_id"]].append((int(t["stop_sequence"]), t["stop_id"], t["arrival_time"], t["departure_time"]))
    check([a["type"] for a in log["approved"]] == ["changed"] * 3 + ["added"], f"Report: {log['approved']}")
    for a in log["approved"]:
        written = a["written"]
        check((written["service_id"], written["shape_id"]) == tuple(trips[written["trip_id"]][k] for k in ("service_id", "shape_id")), str(written))
        check([(s["stop_id"], s["after"]["arrival"], s["after"]["departure"]) for s in a["stop_times"]] == [t[1:] for t in sorted(times[written["trip_id"]])], f"Report times differ from the ZIP: {written}")
        check(a["dates"] == ["20270107", "20270109"], f"Report dates: {a['dates']}")
    check(log["updated_feed_sha256"] == sha256(result) and log["feed_sha256"] == sha256(base.read_bytes()), "Report hashes")
    check([s["stop_id"] for s in log["new_stops"]] == ["0310"] and log["estimated_times"] == 2, f"Report: {log['new_stops']}, {log['estimated_times']}")
    page.get_by_role("button", name="Back to the timetable").click()
    print("PASS new stop: confirmed by hand, shown before and after, and the report equals the ZIP")
    return {"new-stop": result}


def straight_line_captions(page: Page) -> list[str]:
    return [t for t in page.locator(".route-map text").all_text_contents() if "not a road" in t]


def route_editor(page: Page, out: Path) -> dict[str, bytes]:
    folder = out / "route"
    folder.mkdir()
    sample = load_module(OFFLINE / "make_gtfs_sample.py")
    source, base, roads = sample.route_files(), folder / "linja5.zip", folder / "tiet.geojson"
    base.write_bytes(sample.feed(source))
    roads.write_bytes(sample.roads())
    review, notice, write = page.locator("#route-review"), page.locator("#notice"), page.locator('#route-review [data-key="write"]')

    def key(name: str):
        return page.locator(f'#route-review [data-key="{name}"]')

    def way(start: str, end: str):
        return page.get_by_role("button", name=re.compile(f"^Way from {start} to {end}:"))

    def order() -> list[str]:
        return page.locator(".route-stop").evaluate_all("l => l.map(e => e.dataset.row)")

    def new_times() -> list[str]:
        return page.locator("#route-times input").evaluate_all("l => l.map(e => e.value)")

    page.locator("#route-open").click()
    expect(page.locator("#route-title")).to_be_focused()
    page.locator("#route-file").set_input_files({"name": "rikki.zip", "mimeType": "application/zip", "buffer": base.read_bytes()[:900]})
    expect(review.get_by_role("alert")).to_contain_text("not a complete ZIP")
    page.locator("#route-file").set_input_files(base)
    key("line").select_option(label="5 · Satamatie - Äijälä [L5]")
    expect(key("pattern")).to_contain_text("Satamatie → Äijälä · 8 departures · 4 stops")
    check(order() == ["0301", "0302", "0303", "0304"], f"Pattern: {order()}")
    expect(write).to_have_count(0)

    # Without roads there is no way to a stop beside the line, and nothing can be approved.
    key("search").fill("rantak")
    key("found 0321").click()
    expect(key("place")).to_be_focused()
    expect(key("place")).to_have_value("3")
    key("add").click()
    check(order() == ["0301", "0302", "0303", "0321", "0304"], f"After adding: {order()}")
    expect(notice).to_contain_text("8 departures would change, 8 of them cannot be applied yet")
    expect(page.locator("#route-blocked")).to_contain_text("The way from Koulu, piha to Rantakatu is not known. No road file is loaded.")
    expect(page.locator('.route-map [data-way="open"]')).to_have_count(0)
    expect(write).to_be_disabled()
    for name, data, reason in (("kartta.geojson", b"{", "not a GeoJSON file"), ("tm35.geojson", json.dumps({"type": "LineString", "coordinates": [[327000, 6822000], [327100, 6822000]]}).encode(), "longitude and latitude")):
        page.locator("#route-roads").set_input_files({"name": name, "mimeType": "application/json", "buffer": data})
        expect(review.get_by_role("alert")).to_contain_text(reason)
    page.locator("#route-roads").set_input_files(roads)
    expect(page.locator("#route-roads-state")).to_contain_text("4 roads, 1 path not for buses left out · with one-way streets")
    expect(page.locator('.route-map [data-way="road"]')).to_have_count(2)
    expect(page.locator(".route-map .straight")).to_have_count(0)

    # The end is a timing point. It is not moved silently.
    expect(page.locator("#route-blocked")).to_contain_text("Äijälä must stay at 06:15, because it is a timing point of the feed")
    key("later all").check()
    expect(page.locator("#route-blocked")).to_have_count(0)
    expect(page.locator('#route-times tr[data-stop="0321"]')).to_contain_text("estimate")
    estimated = new_times()
    check(estimated[:3] == ["06:00:20", "06:04:20", "06:09:20"] and "06:12:00" < estimated[3] < "06:15:00" and estimated[4] > "06:18:00", f"Estimates: {estimated}")
    page.locator(".route-mapbox").screenshot(path=out / "route-map.png")

    # A straight line only if the user accepts it, and always with its name.
    way("Koulu, piha", "Rantakatu").click()
    expect(page.get_by_role("radio", name=re.compile("Follow roads"))).to_be_checked()
    expect(key("on map")).to_be_visible()  # Also where the page itself chose the roads.
    page.get_by_role("radio", name=re.compile("Accept a straight line")).check()
    check(straight_line_captions(page) == ["straight line, not a road"], f"Captions: {straight_line_captions(page)}")
    expect(page.locator("#route-facts")).to_contain_text("Straight line, not a road: Koulu, piha → Rantakatu")
    dash = page.locator('.route-map [data-way="straight"] .straight').evaluate("e => getComputedStyle(e).strokeDasharray")
    check(dash != "none", "The straight line looks like a road")
    page.locator(".route-mapbox").screenshot(path=out / "route-straight.png")
    key("undo").click()
    expect(page.locator(".route-map .straight")).to_have_count(0)

    # A stop on an unconnected road: a reason, but no line. Undo by keyboard.
    key("search").fill("0322")
    key("found 0322").click()
    key("add").click()
    expect(page.locator("#route-blocked")).to_contain_text("The roads near these stops are not connected in the file")
    key("undo").focus()
    page.keyboard.press("Enter")
    check(order() == ["0301", "0302", "0303", "0321", "0304"], f"After undo: {order()}")
    key("redo").click()
    check("0322" in order(), "Redo did not bring the stop back")
    key("undo").click()

    # Take a stop out, move one and put both back.
    key("remove o1").click()
    expect(notice).to_contain_text("Välipysäkki taken out of this pattern. The stop stays in the feed.")
    expect(page.locator('.route-map .stop.dropped[data-stop="0302"]')).to_have_count(1)
    key("back 1").click()
    key("later n1").click()
    check(order() == ["0301", "0302", "0303", "0304", "0321"], f"After moving: {order()}")
    expect(key("row n1")).to_be_focused()
    key("undo").click()

    # A detour through a chosen point: by typing, and on the map.
    way("Satamatie", "Välipysäkki").click()
    page.get_by_role("radio", name=re.compile("Follow roads")).check()
    old_way = way("Satamatie", "Välipysäkki").text_content()
    key("spot o0>o1").fill("61.0, 20")
    key("add spot").click()
    expect(notice).to_contain_text("There is no road within 50 m of this point")
    key("on map").click()
    expect(page.locator(".route-map.adding")).to_have_count(1)
    where = page.evaluate("""() => { const svg = document.querySelector('.route-map'), r = svg.getBoundingClientRect(), roads = svg.querySelector('path.roads'), box = svg.viewBox.baseVal;
      // The bend of the one-way street at 61.705, 23.115: the point of the roads that is farthest to the right of the old way.
      const lines = roads.getAttribute('d').split('M').filter(Boolean).map(l => l.split('L').map(p => p.split(' ').map(Number))), bend = lines.find(l => l.length === 3)[1];
      svg.scrollIntoView({block: 'center'}); const s = svg.getBoundingClientRect(); return [s.left + bend[0] * s.width / box.width, s.top + bend[1] * s.height / box.height]; }""")
    page.mouse.click(*where)
    expect(notice).to_contain_text("The way passes the chosen point")
    detour = way("Satamatie", "Välipysäkki").text_content()
    check(detour != old_way and "along roads" in detour, f"Detour: {old_way} -> {detour}")
    expect(page.locator(".route-map .via")).to_have_count(1)
    page.locator(".route-mapbox").screenshot(path=out / "route-detour.png")
    key("undo").click()
    key("undo").click()
    expect(way("Satamatie", "Välipysäkki")).to_contain_text("route shape of the feed")

    # Only two dates. Trips of the shared service get their own copies.
    key("scope some").check()
    key("from").fill("2027-01-07")
    key("from").dispatch_event("change")
    key("to").fill("2027-01-10")
    key("to").dispatch_event("change")
    expect(notice).to_contain_text("8 departures would change, 1 of them cannot be applied yet")
    expect(page.locator("#route-blocked")).to_contain_text("Other files refer to this trip (transfers.txt: 1)")

    # Dates on which the departure that is shown does not run.
    key("from").fill("2027-01-10")
    key("from").dispatch_event("change")
    expect(key("trip")).to_have_value("su-600")
    key("trip").select_option("arki-360")
    expect(review).to_contain_text("This departure does not run on the chosen dates")
    expect(page.locator("#route-times input")).to_have_count(0)
    key("from").fill("2027-01-07")
    key("from").dispatch_event("change")
    key("trip").select_option("arki-360")

    # Correct a time by hand. It is not an estimate any more.
    time = key("time n1")
    time.fill("6.99")
    time.press("Tab")
    expect(notice).to_contain_text("Write the time as HH:MM")
    time.fill("06:13")
    time.press("Tab")
    expect(page.locator('#route-times tr[data-stop="0321"]')).to_contain_text("set by hand")
    expect(page.locator('#route-times tr[data-stop="0321"]')).not_to_contain_text("estimate")
    by_hand, reset = page.locator('#route-times tr[data-stop="0321"] small'), key("reset n1")
    check(by_hand.bounding_box()["height"] < 24 and abs(by_hand.bounding_box()["y"] - reset.bounding_box()["y"]) < 16, "The mark of a time set by hand wraps")

    page.locator('[data-key="fold items"]').click()
    expect(review.locator(".match-tag.yes", has_text="Approved")).to_have_count(0)
    page.locator('[data-key="fold grid"]').click()
    grid = page.locator("#route-review .update-grid")
    expect(grid.locator('tr[data-stop="0321"] td').first).to_contain_text("New: 06:13")
    key("compare approved").check()
    expect(grid.locator('tr[data-stop="0321"]')).to_have_count(0)
    key("approve all").click()
    expect(grid.locator('tr[data-stop="0321"] td').first).to_contain_text("New: 06:13")
    expect(write).to_be_enabled()
    # Any other change takes the approvals back.
    key("speed").fill("30")
    key("speed").press("Tab")
    expect(notice).to_contain_text("approvals were removed because the changes are different now")
    key("undo").click()
    key("approve all").click()
    page.locator('.match-card[data-trip="arki-600"] input[type=checkbox]').uncheck()
    step_layout(page, "route editor", "#route-review")
    small = page.evaluate("""() => [...document.querySelectorAll('#route-review :is(button, select, summary, input:not([hidden]))')]
      .filter(e => { const r = e.getBoundingClientRect(); return r.height > 0 && !e.matches('[type=radio],[type=checkbox]') && (r.height < 24 || r.width < 24); }).map(e => e.dataset.key)""")
    check(not small, f"Controls are too small to touch: {small}")
    result = download(page, "Save edited GTFS", out / "route-edited.zip")
    expect(page.locator("#route-done")).to_contain_text("exactly the approved changes")
    review.screenshot(path=out / "route.png")
    log = json.loads(download(page, "Save change report", out / "route-edited-report.json"))

    # The ZIP and the report, read without any code of the page.
    with zipfile.ZipFile(io.BytesIO(result)) as archive:
        content = {name: archive.read(name).decode("utf-8") for name in archive.namelist()}
    check(list(content) == list(source), "The edited ZIP has other files")
    for name in source:
        if name in ("agency.txt", "stops.txt", "routes.txt", "transfers.txt", "feed_info.txt", "oma_tieto.txt"):
            check(content[name] == source[name], f"{name} changed")
        elif name != "trips.txt":
            check(content[name].startswith(source[name]), f"{name} lost or changed old rows")
    before, after, weekend = service_runs(base.read_bytes()), service_runs(result), datetime.date(2027, 1, 10)
    changed = sorted(d for d in before.keys() | after.keys() if before[d] != after[d])
    check(changed == [datetime.date(2027, 1, d) for d in (7, 8, 9, 10)], f"Changed dates: {changed}")

    def served(runs):
        return sorted(run[3][0][3][:5] for run in runs.elements() if any(stop[1] == "0321" for stop in run[3]))

    for date in changed:
        want = ["10:00"] if date == weekend else ["06:00", "07:00", "12:00", "12:10", "23:50"]
        check(served(after[date]) == want and not served(before[date]), f"{date}: Rantakatu is served at {served(after[date])}")
        rest = [Counter({k: n for k, n in runs[date].items() if k[0] != "L5" or k[2] != "0"}) for runs in (before, after)]
        check(rest[0] == rest[1], f"{date}: another line or direction changed")
    files = tables(result)

    def records(name):
        return [dict(zip(files[name][0], line)) for line in files[name][1:]]

    shapes, times, trips = defaultdict(list), defaultdict(list), {t["trip_id"]: t for t in records("trips.txt")}
    for p in records("shapes.txt"):
        shapes[p["shape_id"]].append((float(p["shape_pt_lat"]), float(p["shape_pt_lon"])))
    check(sorted(shapes) == ["R5", "R5_u1"], f"Shapes: {sorted(shapes)}")
    # Worked out by hand: the old way to Koulu, then Rantakatu round to Äijälä.
    check(shapes["R5_u1"] == [(61.7, 23.1), (61.71, 23.11), (61.72, 23.12), (61.72, 23.135), (61.73, 23.135), (61.73, 23.13)], f"New shape: {shapes['R5_u1']}")
    for t in records("stop_times.txt"):
        times[t["trip_id"]].append((int(t["stop_sequence"]), t["stop_id"], t["arrival_time"], t["departure_time"], t["timepoint"]))
    check(len(log["approved"]) == 6, f"Report: {len(log['approved'])} approved")
    for a in log["approved"]:
        written, rows = a["written"], sorted(times[a["written"]["trip_id"]])
        check((written["service_id"], written["shape_id"]) == tuple(trips[written["trip_id"]][k] for k in ("service_id", "shape_id")), str(written))
        check([(s["stop_id"], s["after"]["arrival"], s["after"]["departure"]) for s in a["stop_times"]] == [r[1:4] for r in rows], f"Report times differ from the ZIP: {written}")
        check(all(r[4] == "0" for s, r in zip(a["stop_times"], rows) if s["estimated"]), f"Estimates are not marked in the ZIP: {rows}")
        check(rows[3][3] == "06:13:00" if a["feed_trip"] == "arki-360" else a["stop_times"][3]["estimated"], f"{a['feed_trip']}: {rows[3]}")
        check(all(x[2] <= x[3] and (not i or rows[i - 1][3] <= x[2]) for i, x in enumerate(rows)), f"Times run backwards: {rows}")
    night = next(a for a in log["approved"] if a["feed_trip"] == "arki-1430")
    check(night["stop_times"][-1]["after"]["arrival"] > "24:07:00", f"Night trip: {night['stop_times'][-1]}")
    check([s["source"] for s in log["route_edit"]["segments"]] == ["route shape of the feed"] * 2 + ["road file"] * 2, f"{log['route_edit']['segments']}")
    check(log["updated_feed_sha256"] == sha256(result) and log["feed_sha256"] == sha256(base.read_bytes()), "Report hashes")
    check(sorted(n["feed_trip"] for n in log["not_approved"]) == ["arki-480", "arki-600"], f"Not approved: {log['not_approved']}")

    # On all dates: a stop on the way keeps the shape, and rows are edited in place. Then go on with the saved feed.
    key("reset").click()
    key("scope all").check()
    key("later timing").check()
    page.locator('.route-map [data-other="0320"]').scroll_into_view_if_needed()
    page.locator('.route-map [data-other="0320"] circle.grip').click(force=True)
    expect(page.locator("#route-candidate")).to_contain_text("Kirkonmäki [0320]")
    key("add").click()
    key("approve all").click()
    whole = download(page, "Save edited GTFS", out / "route-on-the-way.zip")
    with zipfile.ZipFile(io.BytesIO(whole)) as archive:
        inside = {n: archive.read(n).decode("utf-8") for n in archive.namelist()}
    check([n for n in source if inside[n] != source[n]] == ["stop_times.txt"], "A stop on the way changed another file")
    rows = [r.split(",") for r in inside["stop_times.txt"].splitlines() if r.startswith("arki-360,")]
    check([(r[3], r[4], r[5]) for r in rows] == [("0301", "10", "1"), ("0302", "20", "0"), ("0320", "21", "0"), ("0303", "30", "0"), ("0304", "40", "1")], f"In place: {rows}")
    check([r[1] for r in rows if r[3] != "0320"] == ["06:00:20", "06:04:20", "06:09:20", "06:15:20"], f"Other times changed: {rows}")
    page.get_by_role("button", name="Edit the saved feed further").click()
    expect(notice).to_contain_text("Choose a line of linja5-edited.zip")
    key("line").select_option(label="5 · Satamatie - Äijälä [L5]")
    expect(key("pattern")).to_contain_text("5 stops")
    page.get_by_role("button", name="Close").click()
    expect(review).to_have_count(0)
    print("PASS route editor: stops added, taken out and moved, roads and straight lines told apart, and the report equals the ZIP")
    return {"route-edited": result, "route-on-the-way": whole}


def studio_times(page: Page) -> dict[str, tuple[list[str], list[str]]]:
    """For each departure: the times in the table and the times of its points in the diagram, as the page shows them."""
    return page.evaluate("""() => { const out = {}, text = (n) => { const c = n.cloneNode(true); c.querySelectorAll('del, .update-quiet, .studio-sign, small').forEach(x => x.remove()); return c.textContent.trim(); };
      for (const id of [...document.querySelectorAll('#studio-matrix thead [data-id]')].map(n => n.dataset.id)) {
        document.querySelector(`#studio-matrix thead [data-id="${CSS.escape(id)}"] b`).click();
        out[id] = [[...document.querySelectorAll(`#studio-matrix tbody [data-id="${CSS.escape(id)}"]`)].map(text).filter(t => /\\d/.test(t)),
          [...document.querySelectorAll('.studio-plot .grip')].map(g => g.getAttribute('aria-valuetext').split(',')[0])]; }
      return out; }""")


def timetable_studio(page: Page, out: Path) -> dict[str, bytes]:
    folder = out / "studio"
    folder.mkdir()
    sample = load_module(OFFLINE / "make_gtfs_sample.py")
    source, base = sample.times_files(), folder / "linja5.zip"
    base.write_bytes(sample.feed(source))
    review, notice, write = page.locator("#studio-review"), page.locator("#notice"), page.locator('#studio-review [data-key="write"]')

    def key(name: str):
        return page.locator(f'#studio-review [data-key="{name}"]')

    def cell(trip: str, row: int):
        return key(f"cell {trip} {row}")

    def shown(trip: str) -> list[str]:
        table, diagram = studio_times(page)[trip]
        check(table == diagram, f"{trip}: the table has {table}, the diagram {diagram}")
        return table

    def drag(trip: str, row: int, minutes: float, finger: bool = False) -> None:
        cell(trip, row).click()
        for _ in range(2):
            key("zoom Zoom in").click()
        grip = page.locator(".studio-plot .grip.here .knob")
        grip.scroll_into_view_if_needed()
        box, scale = grip.bounding_box(), page.evaluate("""() => { const p = document.querySelector('.studio-plot'), l = [...p.querySelectorAll('.hour')], t = (n) => { const [h, m] = n.textContent.split(':'); return h * 60 + +m; };
          return (l[1].getAttribute('x') - l[0].getAttribute('x')) / (t(l[1]) - t(l[0])); }""")
        x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
        if finger:
            touch = page.context.new_cdp_session(page)
            touch.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]})
            for part in (0.3, 0.7, 1):
                touch.send("Input.dispatchTouchEvent", {"type": "touchMove", "touchPoints": [{"x": x + minutes * scale * part, "y": y}]})
            touch.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
            return
        page.mouse.move(x, y)
        page.mouse.down()
        for part in (0.3, 0.7, 1):
            page.mouse.move(x + minutes * scale * part, y + 3)

    page.locator("#studio-open").click()
    expect(page.locator("#studio-title")).to_be_focused()
    page.locator("#studio-file").set_input_files({"name": "rikki.zip", "mimeType": "application/zip", "buffer": base.read_bytes()[:900]})
    expect(review.get_by_role("alert")).to_contain_text("not a complete ZIP")
    page.locator("#studio-file").set_input_files(base)
    key("line").select_option(label="5 · Satamatie - Äijälä [L5]")
    expect(key("direction")).to_contain_text("Satamatie → Äijälä · 9 departures · 2 stop patterns")
    expect(write).to_have_count(0)
    # A skipped stop, a stop without a time, and different arrival and departure.
    expect(cell("arki-660", 1)).to_contain_text("Does not stop")
    expect(cell("arki-720", 1)).to_contain_text("No time in the feed")
    expect(cell("arki-600", 2)).to_have_text("arr 10:07:2010:09:20")
    check(shown("arki-1430") == ["23:50:20", "23:54:20", "23:59:20", "24:05:20"], "Night trip")
    check(all(a == b for a, b in studio_times(page).values()), "The table and the diagram differ")

    # Only with the keyboard: move, type, a slip over midnight, cancel, undo.
    cell("arki-360", 0).click()
    page.keyboard.press("ArrowDown")
    expect(cell("arki-360", 1)).to_be_focused()
    page.keyboard.type("06:05")
    page.keyboard.press("Enter")
    expect(cell("arki-360", 2)).to_be_focused()
    expect(notice).to_contain_text("Välipysäkki, trip arki-360 06:00:20: 06:05. 1 departure is new or changed")
    check(shown("arki-360") == ["06:00:20", "06:05", "06:09:20", "06:15:20"], "Typed time")
    expect(page.locator('.studio-plot .run[data-trip="arki-360"] .was')).to_have_count(1)
    cell("arki-1430", 3).click()
    page.keyboard.press("Enter")
    page.keyboard.type("00:06")
    page.keyboard.press("Enter")
    expect(notice).to_contain_text("Write 24:06 instead of 00:06")
    page.keyboard.press("Escape")
    expect(cell("arki-1430", 3)).to_have_text("24:05:20")
    expect(page.locator("#studio-one")).to_contain_text("24:05:20 is 00:05:20 on the next calendar day")
    page.keyboard.press("Control+z")
    check(shown("arki-360")[1] == "06:04:20", "Undo with the keyboard")
    expect(notice).to_contain_text("Undone. No departure changes.")

    # Dragging a point: both views show the time before it is let go, Escape cancels, and one step undoes it.
    key("reach later").check()
    drag("arki-420", 2, 4)
    expect(cell("arki-420", 2)).to_contain_text("Now: 07:13:20")
    expect(page.locator(".studio-plot .grip.here")).to_have_attribute("aria-valuetext", "07:13:20, in the feed 07:09:20")
    page.keyboard.press("Escape")
    page.mouse.up()
    expect(notice).to_contain_text("Moving was cancelled")
    check(shown("arki-420") == ["07:00:20", "07:04:20", "07:09:20", "07:15:20"], "A cancelled drag changed something")
    # A finger moves the point and does not scroll the diagram.
    drag("arki-480", 1, 3, finger=True)
    check(shown("arki-480") == ["08:00:20", "08:07:20", "08:12:20", "08:18:20"], f"Drag with a finger: {shown('arki-480')}")
    key("undo").click()
    drag("arki-420", 2, 4)
    page.mouse.up()
    check(shown("arki-420") == ["07:00:20", "07:04:20", "07:13:20", "07:19:20"], "Drag with later stops")
    key("undo").click()
    check(shown("arki-420")[2] == "07:09:20", "Undo of a drag")
    key("redo").click()
    # The same with the arrow keys on the point.
    cell("arki-600", 2).click()
    page.locator(".studio-plot .grip.here").focus()
    for name in ("ArrowRight", "ArrowRight", "Shift+ArrowLeft"):
        page.keyboard.press(name)
    expect(page.locator(".studio-plot .grip.here")).to_be_focused()
    expect(page.locator("#studio-one")).to_contain_text("stays 2 min")
    check(shown("arki-600") == ["10:00:20", "10:04:20", "10:06:20", "10:12:20"], "Arrow keys keep the time at the stop")
    key("undo").click()
    check(shown("arki-600")[2] == "10:09:20", "Several presses are one step")

    # New departures every 15 minutes with a longer journey in the peak. One is already there.
    cell("arki-730", 0).click()
    key("fold add").click()
    key("form first").fill("12:10:20")
    key("form last").fill("13:20")
    expect(page.locator("#studio-plan")).to_have_text("Adds 4 departures: 12:25:20, 12:40:20, 12:55:20, 13:10:20, each on 20 dates. Leaves out 12:10:20, because a departure with the same stops is already there.")
    key("every 30").check()
    expect(page.locator("#studio-plan")).to_contain_text("Adds 2 departures: 12:40:20, 13:10:20")
    key("fold rules").click()
    key("band 0 from").fill("13:00")
    key("band 0 to").fill("16:00")
    key("band 0 pct").fill("150")
    key("form profile").check()
    key("generate").click()
    expect(notice).to_contain_text("Two periods overlap")
    expect(key("band 1 from")).to_be_focused()
    key("drop band 1").click()
    key("generate").click()
    expect(notice).to_contain_text("2 new departures added and selected. 1 left out")
    check([shown(t) for t in ("+1", "+2")] == [["12:40:20", "12:44:20", "12:49:20", "12:55:20"], ["13:10:20", "13:16:20", "13:23:50", "13:32:50"]], f"New: {shown('+1')} {shown('+2')}")
    expect(page.locator("#studio-legend")).to_contain_text("New departure")
    # A longer time at one stop, only for the selected ones, and not twice.
    key("form row").select_option(label="Koulu, piha [0303]")
    key("form dwell").fill("1:30")
    key("use dwell").click()
    key("use dwell").click()
    expect(notice).to_contain_text("Nothing is different")
    check(shown("+1")[2:] == ["12:50:50", "12:56:50"], f"Dwell: {shown('+1')}")
    # Rules leave typed and dragged times alone.
    key("fold change").click()
    key("pick all").click()
    key("band 0 from").fill("06:30")
    key("use profile").click()
    expect(notice).to_contain_text("1 departure with typed or dragged times was left alone")
    check(shown("arki-420")[3] == "07:19:20" and shown("arki-480")[3] == "08:22:50" and shown("arki-600")[3] == "10:21:50", "Journey time in a period")
    key("undo").click()

    # Also if the whole departure moved with the typed time.
    key("reach trip").check()
    cell("arki-480", 1).click()
    key("nudge 60").click()
    key("use profile").click()
    expect(notice).to_contain_text("2 departures with typed or dragged times were left alone")
    check(shown("arki-480") == ["08:01:20", "08:05:20", "08:10:20", "08:16:20"], f"A rule replaced a typed time: {shown('arki-480')}")
    key("undo").click()
    key("undo").click()

    # Conflicts: the same vehicle on another line, overtaking, and times that cannot be.
    key("pick none").click()
    page.locator('#studio-matrix [data-key="cell arki-360 -1"] input').check()
    key("form by").fill("10")
    key("shift 1").click()
    expect(page.locator("#studio-fresh")).to_contain_text("The same vehicle (block A1) would be on two trips at once: trip arki-360 06:10:20 and trip kuusi-380")
    key("reach stop").check()
    cell("arki-720", 3).click()
    page.keyboard.press("Enter")
    page.keyboard.type("12:30")
    page.keyboard.press("Enter")
    expect(page.locator("#studio-fresh")).to_contain_text("One overtakes the other before Äijälä, 12:25:20: trip arki-720 12:00:20 and trip arki-730 12:10:20")
    expect(page.locator(".studio-plot .clash")).not_to_have_count(0)
    page.locator("#studio-fresh li", has_text="overtakes").get_by_role("button").click()
    expect(cell("arki-720", 3)).to_be_focused()
    page.keyboard.press("Enter")
    page.keyboard.type("12:05")
    page.keyboard.press("Tab")
    expect(page.locator("#studio-blocked")).to_contain_text("Time would run backwards from Koulu, piha 12:09:20 to Äijälä 12:05.")
    expect(cell("arki-720", 3)).to_contain_text("Not possible")
    page.locator("#studio-review").screenshot(path=out / "studio-conflicts.png")
    key("undo").click()
    key("undo").click()

    # The other direction is saved apart, and the page says so.
    key("direction").select_option(index=1)
    expect(page.locator("#studio-elsewhere")).to_contain_text("unsaved changes in another direction: Satamatie → Äijälä")
    key("direction").select_option(index=0)
    expect(page.locator("#studio-elsewhere")).to_have_count(0)

    # Only on some dates. A trip that transfers.txt refers to cannot be split.
    key("scope some").check()
    key("from").fill("2027-01-07")
    key("from").dispatch_event("change")
    key("to").fill("2027-01-08")
    key("to").dispatch_event("change")
    expect(key("date").locator("option")).to_have_count(2)
    cell("arki-480", 0).click()
    key("nudge 60").click()
    expect(page.locator("#studio-blocked")).to_contain_text("Other files refer to this trip (transfers.txt: 1)")
    key("undo").click()

    # Approval belongs to what is shown. A conflict in the saved file must be confirmed.
    expect(write).to_be_disabled()
    key("approve all").click()
    expect(page.locator("#studio-risk")).to_contain_text("The approved departures cause 1 conflict in the saved file")
    expect(write).to_be_disabled()
    key("ack").check()
    expect(write).to_be_enabled()
    cell("arki-360", 0).click()
    key("nudge 60").click()
    expect(notice).to_contain_text("1 approval was removed because the changes are different now")
    key("undo").click()
    key("approve all").click()
    expect(key("ack")).not_to_be_checked()
    key("ack").check()
    key("fold items").click()
    page.locator('.match-card[data-trip="+2"] input[type=checkbox]').uncheck()
    key("fold grid").click()
    key("compare approved").check()
    expect(review.locator(".update-grid thead th")).to_have_count(4)
    step_layout(page, "Timetable Studio", "#studio-review")
    small = page.evaluate("""() => [...document.querySelectorAll('#studio-review :is(button, select, summary, input:not([hidden]))')]
      .filter(e => { const r = e.getBoundingClientRect(); return r.height > 0 && !e.matches('[type=radio],[type=checkbox]') && (r.height < 24 || r.width < 24); }).map(e => e.dataset.key)""")
    check(not small, f"Controls are too small to touch: {small}")
    result = download(page, "Save new timetable", out / "studio-timetable.zip")
    expect(page.locator("#studio-done")).to_contain_text("exactly the approved changes")
    review.screenshot(path=out / "studio.png")
    log = json.loads(download(page, "Save change report", out / "studio-timetable-report.json"))

    # The ZIP and the report, read without any code of the page. The expected times are worked out by hand.
    with zipfile.ZipFile(io.BytesIO(result)) as archive:
        content = {name: archive.read(name).decode("utf-8") for name in archive.namelist()}
    check(list(content) == list(source), "The ZIP has other files")
    for name in source:
        if name != "trips.txt":  # There, trips that change on two dates get another service.
            check(content[name].startswith(source[name]) if name in ("stop_times.txt", "calendar.txt", "calendar_dates.txt") else content[name] == source[name], f"{name} lost or changed old rows")
    before, after = service_runs(base.read_bytes()), service_runs(result)
    check([d for d in sorted(before.keys() | after.keys()) if before[d] != after[d]] == [datetime.date(2027, 1, d) for d in (7, 8)], "Other dates changed")

    def line5(*times):
        return ("L5", "Äijälä", "0", tuple((10 * n, stop, *(t if isinstance(t, tuple) else (t, t))) for n, (stop, t) in enumerate(zip(("0301", "0302", "0303", "0304"), times), 1)))

    gone = [line5("06:00:20", "06:04:20", "06:09:20", "06:15:20"), line5("07:00:20", "07:04:20", "07:09:20", "07:15:20")]
    there = [line5("06:10:20", "06:14:20", "06:19:20", "06:25:20"), line5("07:00:20", "07:04:20", "07:13:20", "07:19:20"), line5("12:40:20", "12:44:20", ("12:49:20", "12:50:50"), "12:56:50")]
    for d in (7, 8):
        day = datetime.date(2027, 1, d)
        check((before[day] - after[day], after[day] - before[day]) == (Counter(gone), Counter(there)), f"{day}: {before[day] - after[day]} -> {after[day] - before[day]}")
    files = tables(result)
    trips, times = {r[2]: dict(zip(files["trips.txt"][0], r)) for r in files["trips.txt"][1:]}, defaultdict(list)
    for r in files["stop_times.txt"][1:]:
        times[r[0]].append((r[3], r[1], r[2], r[5]))
    check(len(log["approved"]) == 3 and [n["based_on"] for n in log["not_approved"]] == ["arki-730"], f"Report: {log['approved']}")
    for a in log["approved"]:
        trip = a["written"]["trip_id"]
        check([(x["stop_id"], x["after"]["arrival"], x["after"]["departure"]) for x in a["stop_times"]] == [r[:3] for r in times[trip]], f"{trip}: the report differs from the ZIP")
        check([r[3] for r in times[trip]] == ["1", "0", "0", "1"], f"{trip}: timepoint changed")
        check(trips[trip]["block_id"] == ("A1" if a["feed_trip"] == "arki-420" else ""), f"{trip}: vehicle block {trips[trip]['block_id']}")
    check([x["set_by"] for a in log["approved"] if a["feed_trip"] == "arki-420" for x in a["stop_times"]] == ["feed", "feed", "hand", "moved"], "Who set the times")
    check([c["type"] for c in log["timetable_edit"]["conflicts"] if c["type"] != "irregular interval"] == ["same vehicle on two trips"], f"{log['timetable_edit']['conflicts']}")
    check(log["updated_feed_sha256"] == sha256(result) and log["feed_sha256"] == sha256(base.read_bytes()), "Report hashes")

    # Go on with the saved feed: the new times are its times now, and nothing is changed.
    page.get_by_role("button", name="Edit the saved feed further").click()
    expect(notice).to_contain_text("Choose a line of linja5-timetable.zip")
    key("line").select_option(label="5 · Satamatie - Äijälä [L5]")
    key("date").select_option(label="Thu 7 Jan 2027")
    check(sorted(t[0] for t, _ in studio_times(page).values()) == ["06:10:20", "07:00:20", "08:00:20", "10:00:20", "11:00:20", "12:00:20", "12:10:20", "12:40:20", "23:50:20"], "Round trip")
    expect(write).to_have_count(0)
    page.get_by_role("button", name="Close").click()
    expect(review).to_have_count(0)
    print("PASS Timetable Studio: typed, dragged and generated times agree in table, diagram, report and ZIP; conflicts and dates hold")
    return {"studio-timetable": result}


def vehicle_blocks(page: Page, out: Path) -> dict[str, bytes]:
    folder = out / "blocks"
    folder.mkdir()
    sample = load_module(OFFLINE / "make_gtfs_sample.py")
    source, base = sample.times_files(), folder / "linja5-blocks.zip"
    base.write_bytes(sample.feed(source))
    review, notice, write = page.locator("#studio-review"), page.locator("#notice"), page.locator('#studio-review [data-key="write"]')

    def key(name: str):
        return page.locator(f'#studio-review [data-key="{name}"]')

    page.locator("#blocks-open").click()
    expect(page.locator("#studio-title")).to_contain_text("Vehicle Blocks")
    page.locator("#studio-file").set_input_files(base)
    key("line").select_option(label="5 · Satamatie - Äijälä [L5]")
    expect(page.locator("#blocks-gantt")).to_be_visible(timeout=120000)

    # Check initial KPI counts & overnight/mate visibility on Thu 7 Jan 2027.
    key("date").select_option(label="Thu 7 Jan 2027")
    unassigned_before = int(page.locator("#blk-stat-unassigned").text_content())
    check(unassigned_before > 0, f"Expected unassigned trips, got {unassigned_before}")
    expect(page.locator("#blocks-gantt .blk-bar.mate")).not_to_have_count(0)

    # Deterministic generator fills unassigned trips without silently assuming unknown transfers are zero.
    key("blk min-layover").fill("5")
    key("blk min-layover").press("Tab")
    key("blk generate").click()
    expect(page.locator("#blk-stat-unassigned")).to_have_text("0")
    expect(notice).to_contain_text("Generated blocks:")
    gen_vehicles = int(page.locator("#blk-stat-vehicles").text_content())
    check(gen_vehicles >= 1, "Expected at least 1 vehicle")

    # Sync + Undo/Redo with Timetable Studio: undo reverts generation back to unassigned trips.
    key("undo").click()
    expect(page.locator("#blk-stat-unassigned")).to_have_text(str(unassigned_before))
    key("redo").click()
    expect(page.locator("#blk-stat-unassigned")).to_have_text("0")

    # Cross-tab sync: switch to Timetable, shift one trip, switch back to Blocks, undo twice!
    key("tab timetable").click()
    expect(page.locator("#studio-matrix")).to_be_visible()
    key("cell arki-480 0").click()
    key("nudge 60").click()
    key("tab blocks").click()
    expect(page.locator("#blocks-gantt")).to_be_visible()
    key("undo").click()  # undoes nudge 60
    key("undo").click()  # undoes generate blocks
    expect(page.locator("#blk-stat-unassigned")).to_have_text(str(unassigned_before))

    # Manual reassignment: assigning arki-480 (08:00-08:15, 0301->0304) to A1 creates an UNKNOWN TRANSFER after arki-420 (ends 0304 -> starts 0301).
    # Export must be BLOCKED (never silently assume zero!).
    key("blk arki-480").click()
    key("blk assign-select").select_option("A1")
    expect(page.locator("#blk-unk-box")).to_be_visible()
    expect(page.locator("#studio-blocked")).to_contain_text("Unknown transfer")
    expect(write).to_be_disabled()
    key("undo").click()
    expect(page.locator("#blk-unk-box")).to_have_count(0)

    # Manual reassignment: assigning paluu-390 (06:30-06:45, dir 1) to A1 OVERLAPS mate kuusi-380 (06:20-06:35) -> export must be BLOCKED!
    key("blk paluu-390").click()
    key("blk assign-select").select_option("A1")
    expect(page.locator("#blk-fresh-box")).to_be_visible()
    expect(page.locator("#studio-blocked")).to_contain_text("overlaps")
    expect(write).to_be_disabled()
    # Revert invalid edit via Undo.
    key("undo").click()
    expect(page.locator("#blk-fresh-box")).to_have_count(0)

    # Drag a trip bar across vehicles (Escape cancels first, then actual accessible move via Shift+Arrow).
    bar = page.locator('#blocks-gantt .blk-bar[data-trip-id="arki-480"]')
    bar.scroll_into_view_if_needed()
    box = bar.bounding_box()
    cx, cy = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    page.mouse.move(cx, cy)
    page.mouse.down()
    page.mouse.move(cx, cy - 44, steps=4)
    page.keyboard.press("Escape")
    page.mouse.up()
    expect(notice).to_contain_text("cancelled")

    # Keyboard accessible reassignment via Shift+ArrowUp on arki-480 (Unassigned -> last vehicle row) then Undo.
    key("blk arki-480").focus()
    page.keyboard.press("Shift+ArrowUp")
    expect(page.locator("#blk-stat-unassigned")).to_have_text(str(unassigned_before - 1))
    key("undo").click()
    expect(page.locator("#blk-stat-unassigned")).to_have_text(str(unassigned_before))
    key("blk arki-480").focus()
    # Assign arki-480 to a new unique vehicle block ONLY on Thu 7 Jan 2027 (no leak to other days!).
    key("scope day").check()
    expect(key("date").locator("option")).to_have_count(1)
    # arki-480 has transfers.txt ref so partial-date split MUST be blocked!
    key("blk new-vehicle").click()
    expect(page.locator("#studio-blocked")).to_contain_text("transfers.txt")
    key("undo").click()

    # Now pick arki-600 (no transfers ref) and assign it to a new block ONLY on Thu 7 Jan 2027!
    key("blk arki-600").click()
    key("blk new-vehicle").click()
    new_blk = key("blk assign-select").input_value()
    check(new_blk not in ("", "A1"), f"Expected new block ID, got {new_blk}")
    expect(page.locator("#studio-blocked")).to_have_count(0)

    # Capture screenshot before rapid viewport resizes (avoiding resize re-render race during screenshot stability check).
    expect(review).to_be_visible()
    review.screenshot(path=out / "blocks.png")

    # Responsive & touch-target check across 320 to 1280px.
    step_layout(page, "Vehicle Blocks", "#studio-review")

    # Approve and save date-scoped block ZIP + report.
    key("approve all").click()
    expect(write).to_be_enabled()
    result = download(page, "Save new timetable", out / "blocks-fleet.zip")
    expect(page.locator("#studio-done")).to_contain_text("exactly the approved changes")
    log = json.loads(download(page, "Save change report", out / "blocks-fleet-report.json"))

    # Independent Python round-trip verification: ONLY Thu 7 Jan 2027 got new_blk for arki-600!
    files = tables(result)
    trips_hdr = files["trips.txt"][0]
    t_rows = [dict(zip(trips_hdr, r)) for r in files["trips.txt"][1:]]
    # Parse active dates per service_id independently.
    cal_dates: dict[str, set[str]] = defaultdict(set)
    if "calendar.txt" in files:
        c_hdr = files["calendar.txt"][0]
        wd = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
        for r in files["calendar.txt"][1:]:
            row = dict(zip(c_hdr, r))
            d = datetime.datetime.strptime(row["start_date"], "%Y%m%d").date()
            end = datetime.datetime.strptime(row["end_date"], "%Y%m%d").date()
            while d <= end:
                if row[wd[d.weekday()]] == "1":
                    cal_dates[row["service_id"]].add(d.strftime("%Y%m%d"))
                d += datetime.timedelta(days=1)
    if "calendar_dates.txt" in files:
        for sid, dt, et in files["calendar_dates.txt"][1:]:
            if et == "1":
                cal_dates[sid].add(dt)
            else:
                cal_dates[sid].discard(dt)
    jan7 = [r["block_id"] for r in t_rows if (r["trip_id"] == "arki-600" or r["trip_id"].startswith("arki-600_u")) and "20270107" in cal_dates[r["service_id"]]]
    jan8 = [r["block_id"] for r in t_rows if (r["trip_id"] == "arki-600" or r["trip_id"].startswith("arki-600_u")) and "20270108" in cal_dates[r["service_id"]]]
    check(jan7 == [new_blk], f"2027-01-07 block_id mismatch: {jan7} vs [{new_blk}]")
    check(jan8 == [""], f"2027-01-08 leaked block_id: {jan8}")
    check(log["vehicle_blocks"]["vehicle_count_max"] >= 1, "Missing vehicle_blocks summary in report")
    check(log["approved"][0]["written"]["block_id"] == new_blk, "Report block_id mismatch")
    check(log["updated_feed_sha256"] == sha256(result), "Report SHA-256 mismatch")
    # Unrelated line L6 mate untouched.
    check(any(r["trip_id"] == "kuusi-380" and r["block_id"] == "A1" for r in t_rows), "Mate block changed")

    # Round-trip reload: saved feed shows new_blk on Thu 7 Jan and unassigned on Fri 8 Jan!
    page.get_by_role("button", name="Edit the saved feed further").click()
    expect(notice).to_contain_text("Choose a line of linja5-blocks-blocks.zip")
    key("line").select_option(label="5 · Satamatie - Äijälä [L5]")
    key("date").select_option(label="Thu 7 Jan 2027")
    expect(page.locator(f'#blocks-gantt .blk-label-row[data-block="{new_blk}"]')).to_have_count(1)
    key("date").select_option(label="Fri 8 Jan 2027")
    expect(page.locator(f'#blocks-gantt .blk-label-row[data-block="{new_blk}"]')).to_have_count(0)
    page.get_by_role("button", name="Close").click()
    expect(review).to_have_count(0)
    print("PASS Vehicle Blocks & Fleet Timeline: generate, drag/cancel, keyboard, sync/undo, invalid blocked, date-split no-leak, round-trip")
    return {"blocks-fleet": result}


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
                feeds[label].update(stop_matching(page, engine, folder))
                feeds[label].update(feed_update(page, engine, folder))
                feeds[label].update(new_stops(page, folder))
                feeds[label].update(route_editor(page, folder))
                feeds[label].update(timetable_studio(page, folder))
                feeds[label].update(vehicle_blocks(page, folder))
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
