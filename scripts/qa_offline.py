"""Browser QA for the single-file GTFS Builder (builder/offline/index.html).

Loads the page in Chrome under the documented Content-Security-Policy, switches the network off,
then fixes and exports the Demo sample and maps a synthetic Polish workbook. It also checks the
mapping layout at six widths and works through it by keyboard. Exported feeds must
match the Python engine. Writes the downloads, screenshots and ``manifest.json``.

    uv run --with playwright==1.64.0 python scripts/qa_offline.py --out-dir out/offline-qa
    uv run --with playwright==1.64.0 python scripts/qa_offline.py --url https://host/builder/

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
    check(feeds["desktop"] == feeds["mobile"], "Desktop and mobile exports differ")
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
