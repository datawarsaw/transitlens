"""Synthetic local Builder end-to-end checks in Chromium, Firefox and WebKit.

    uv run --with playwright==1.64.0 python scripts/qa_regression.py [chromium firefox webkit]

Each browser runs the Demo fix -> corrected XLSX -> reimport -> identical ZIP and warning-only
export on a desktop window, a 390 px window and a touch or emulated phone; the same flow with the
keyboard only; date warnings at the agency midnight with an opposite browser timezone; invalid and
oversized inputs; and a timed import close to 150,000 cells. Writes downloads, screenshots and
``report.json`` to ``out/regression``, also when a check fails. Uses synthetic data only.

QA_CHROMIUM_CHANNEL (default "chrome", empty for Playwright's Chromium), QA_LARGE_TOTAL_MS and
QA_LARGE_GAP_MS override the browser and the large-import limits.
"""
import base64
import hashlib
import json
import os
import re
import sys
import threading
import time
import traceback
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "builder"))
import engine  # noqa: E402
import server  # noqa: E402

OUT = ROOT / "out" / "regression"
CHANNEL = os.environ.get("QA_CHROMIUM_CHANNEL", "chrome") or None
LARGE_TOTAL_MS = int(os.environ.get("QA_LARGE_TOTAL_MS", "20000"))
LARGE_GAP_MS = int(os.environ.get("QA_LARGE_GAP_MS", "2000"))
PHONES = {"chromium": "Pixel 7", "webkit": "iPhone 13"}  # Firefox has no mobile emulation.
XLSX = server.XLSX_CONTENT_TYPE
RESULTS = {}


def sample(name="Example"):
    return engine.parse_xlsx((ROOT / f"builder/{name}.xlsx").read_bytes())


def xlsx(book):
    return server.build_corrected_xlsx(book, engine)


def watch(page):
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("requestfailed", lambda r: errors.append(f"request failed: {r.url}"))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.set_default_timeout(15000)
    return errors


def drop(page, data, name="test.xlsx"):
    page.locator("#dropzone").evaluate("""(el, [b64, name]) => {
        const file = new File([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], name);
        const event = new Event("drop", {bubbles:true, cancelable:true});
        Object.defineProperty(event, "dataTransfer", {value:{files:[file]}});
        el.dispatchEvent(event);
    }""", [base64.b64encode(data).decode(), name])


def drop_ok(page, data, timeout=60000):
    drop(page, data)
    expect(page.locator("#btn-next")).to_have_text("Validate workbook", timeout=timeout)


def shot(page, name, **options):
    # A WebKit screenshot injects a style sheet, which the Builder's CSP refuses and reports as a
    # page error. Keep the CSP check strict: WebKit is photographed only after a failure.
    if page.context.browser.browser_type.name != "webkit" or name.startswith("FAIL"):
        page.screenshot(path=OUT / name, **options)


def no_overflow(page):
    width, scroll = page.evaluate("() => [screen.width && Math.min(innerWidth, screen.width) || innerWidth,"
                                  " document.documentElement.scrollWidth]")
    assert scroll <= width + 1, f"horizontal overflow: {scroll} > {width}"


def save(page, trigger, name):
    with page.expect_download() as download:
        trigger()
    path = OUT / name
    download.value.save_as(path)
    return path.read_bytes()


# ---------------------------------------------------------------------------
# Pointer and touch flow
# ---------------------------------------------------------------------------
def flow(page, url, label, touch):
    errors = watch(page)

    def act(locator):
        expect(locator).to_be_enabled()
        if touch:
            locator.tap()
        else:
            locator.click()

    def advance(text):
        button = page.locator("#btn-next")
        expect(button).to_have_text(text)
        act(button)

    def export(suffix):
        advance("Review export")
        button = page.locator("#btn-next")
        expect(button).to_have_text("Download ZIP")
        no_overflow(page)
        return save(page, lambda: act(button), label + suffix)

    page.goto(url)
    no_overflow(page)
    with page.expect_file_chooser() as chooser:
        act(page.locator("#btn-choose-file"))
    chooser.value.set_files(ROOT / "builder/Demo.xlsx")
    advance("Validate workbook")
    expect(page.locator("#btn-next")).to_have_text("Fix first error")
    if label == "chromium-desktop":
        # Save the rendered issues state for repeatable offline accessibility audits.
        html = page.evaluate("""css => {
            const root = document.documentElement.cloneNode(true);
            root.querySelectorAll("script,link").forEach(el => el.remove());
            const style = document.createElement("style");
            style.textContent = css;
            root.querySelector("head").append(style);
            return "<!doctype html>" + root.outerHTML;
        }""", (ROOT / "builder/styles.css").read_text(encoding="utf-8"))
        (OUT / "issues.html").write_text(html, encoding="utf-8")
    no_overflow(page)
    shot(page, f"{label}-issues.png")
    advance("Fix first error")
    for i in range(2):
        field = page.locator("#cell-editor-input")
        expect(field).to_be_focused()
        ref = field.get_attribute("data-ref")
        field.fill({"Times!D3": "08:42", "Times!A4": "003"}[ref])
        field.press("Enter")
        no_overflow(page)
        if not i:
            advance("Jump to remaining error")
    advance("Run validation again")
    act(page.locator('[data-step="1"]'))
    act(page.locator("#btn-use-example"))
    dialog = page.locator("#discard-dialog")
    expect(dialog).to_be_visible()
    assert dialog.evaluate("d => d.contains(document.activeElement) && d.scrollWidth <= d.clientWidth")
    shot(page, f"{label}-dialog.png")
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    act(page.locator('[data-step="3"]'))
    link = page.get_by_text("Download corrected .xlsx", exact=True).first
    corrected = save(page, lambda: act(link), f"{label}.xlsx")
    original = export(".zip")
    advance("Start a new import")
    drop_ok(page, corrected)
    advance("Validate workbook")
    assert export("-repeat.zip") == original, "XLSX roundtrip changed the ZIP"
    advance("Start a new import")
    book = engine.parse_xlsx(corrected)
    book["Stops"][1][2:4] = ["0", "0"]
    drop_ok(page, xlsx(book))
    advance("Validate workbook")
    expect(page.get_by_text("These values are allowed", exact=False)).to_be_visible()
    assert export("-warning.zip") == engine.build_zip(book)
    assert not errors, errors
    return hashlib.sha256(original).hexdigest()


# ---------------------------------------------------------------------------
# Keyboard only
# ---------------------------------------------------------------------------
def tab_to(page, locator):
    """Tab forwards, then backwards: not every headless browser wraps around at the end."""
    expect(locator).to_be_visible()
    expect(locator).to_be_enabled()
    for key in ["Tab"] * 150 + ["Shift+Tab"] * 300:
        if locator.evaluate("el => el === document.activeElement"):
            return
        page.keyboard.press(key)
    raise AssertionError(f"not reachable with Tab: {locator}")


def visible_focus(locator):
    style = locator.evaluate("""el => {const s = getComputedStyle(el);
        return [s.outlineStyle, s.outlineWidth, s.boxShadow]}""")
    assert (style[0] != "none" and style[1] != "0px") or style[2] != "none", f"no visible focus: {style}"


def keyboard(page, url, label, expected_zip):
    """No mouse, touch, drop or programmatic focus: Tab, Shift+Tab, Enter, Escape and typing."""
    errors = watch(page)

    def press(locator, key="Enter"):
        tab_to(page, locator)
        visible_focus(locator)
        page.keyboard.press(key)

    def advance(text):
        button = page.locator("#btn-next")
        expect(button).to_have_text(text)
        press(button)

    page.goto(url)
    with page.expect_file_chooser() as chooser:
        press(page.locator("#btn-choose-file"))
    chooser.value.set_files(ROOT / "builder/Demo.xlsx")
    advance("Validate workbook")
    advance("Fix first error")
    for i in range(2):
        field = page.locator("#cell-editor-input")
        expect(field).to_be_focused()
        value = {"Times!D3": "08:42", "Times!A4": "003"}[field.get_attribute("data-ref")]
        page.keyboard.press("ControlOrMeta+A")
        page.keyboard.type(value)
        page.keyboard.press("Enter")
        if not i:
            advance("Jump to remaining error")
    advance("Run validation again")
    press(page.locator('[data-step="1"]'))
    press(page.locator("#btn-use-example"))
    dialog = page.locator("#discard-dialog")
    expect(dialog).to_be_visible()
    for _ in range(8):  # A modal dialog keeps the focus inside.
        page.keyboard.press("Tab")
        assert dialog.evaluate("d => d.contains(document.activeElement) || document.activeElement === document.body")
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    press(page.locator('[data-step="3"]'))
    advance("Review export")
    expect(page.locator("#btn-next")).to_have_text("Download ZIP")
    data = save(page, lambda: press(page.locator("#btn-next")), f"{label}.zip")
    assert hashlib.sha256(data).hexdigest() == expected_zip, "keyboard flow exported another ZIP"
    assert not errors, errors


# ---------------------------------------------------------------------------
# Timezones, invalid input, size
# ---------------------------------------------------------------------------
def midnight(browser, url):
    """Past-date warnings follow the agency's day, whatever the browser timezone is."""
    pairs = (("Pacific/Kiritimati", "Pacific/Pago_Pago"), ("Pacific/Pago_Pago", "Pacific/Kiritimati"))
    for agency_zone, browser_zone in pairs:
        context = browser.new_context(timezone_id=browser_zone, locale="en-GB")
        page = context.new_page()
        errors = watch(page)
        for days_ago in (0, 1):
            for attempt in range(2):
                today = datetime.now(ZoneInfo(agency_zone)).date()
                day = today - timedelta(days=days_ago)
                book = sample()
                book["Agency"][1][3] = agency_zone
                book["Service dates"] = [book["Service dates"][0], [book["Service dates"][1][0], f"{day:%Y%m%d}"]]
                page.goto(url)
                drop_ok(page, xlsx(book))
                expect(page.locator("#workbook-summary-bar")).to_contain_text(f"{day.day} {day:%B %Y}")
                page.locator("#btn-next").click()
                expect(page.locator("#btn-next")).to_have_text("Review export")
                warnings = page.get_by_text(f"Service date {day:%Y%m%d} is in the past", exact=False).count()
                if datetime.now(ZoneInfo(agency_zone)).date() == today or attempt:
                    break  # Otherwise midnight passed during the check: repeat it once.
            assert bool(warnings) == bool(days_ago), f"{agency_zone} {day}: {warnings} past-date warnings"
        assert not errors, errors
        context.close()


def invalid(page, url):
    page.set_default_timeout(15000)
    crashes = []
    page.on("pageerror", lambda e: crashes.append(str(e)))
    page.goto(url)
    alert = page.locator("#global-alert")
    valid = xlsx(sample())
    cases = (
        ("notes.txt", b"hello", "select an Excel .xlsx"),
        ("empty.xlsx", b"", "empty"),
        ("text.xlsx", "not a workbook \U0001f68c".encode(), None),
        ("cut.xlsx", valid[: len(valid) // 2], None),
        ("\u017c\u00f3\u0142\u0107-\U0001f68c" * 40 + ".xlsx", b"PK\x03\x04junk", None),
        ("big.xlsx", b"0" * (server.MAX_UPLOAD_BYTES + 1), "too large"),
    )
    for name, data, message in cases:
        page.goto(url)
        drop(page, data, name)
        expect(alert).to_be_visible()
        if message:
            expect(alert).to_contain_text(message)
        expect(page.locator("#btn-choose-file")).to_be_enabled()
        no_overflow(page)

    # One stop name of 4,096 four-byte characters is the limit; one more is refused.
    for length in (4097, 4096):
        book = sample()
        name = "\U0001f68f" * length
        old = book["Stops"][1][1]
        book["Stops"][1][1] = name
        for row in book["Times"][1:]:
            row[1] = name if row[1] == old else row[1]
        page.goto(url)
        if length > 4096:
            buffer = oversized_cell_workbook(book)
            drop(page, buffer)
            expect(alert).to_contain_text("4,096 characters")
        else:
            drop_ok(page, xlsx(book))
            page.locator("#btn-next").click()
            expect(page.locator("#btn-next")).to_have_text("Review export")
            page.locator("#btn-next").click()
            expect(page.locator("#btn-next")).to_have_text("Download ZIP")
            data = save(page, lambda: page.locator("#btn-next").click(), "unicode-limit.zip")
            assert data == engine.build_zip(book)

    # The app still works after every rejection.
    page.goto(url)
    page.locator("#btn-use-demo").click()
    expect(page.locator("#btn-next")).to_have_text("Validate workbook")
    assert not crashes, crashes

    api = page.context.request
    for path, expected in (("api/validate", 400), ("api/export", 400), ("api/export-xlsx", 422)):
        reply = api.post(url + path, data=b'{"workbook":{"Agency":[["\\ud800"]]}}',
                         headers={"Content-Type": "application/json"})
        assert reply.status == expected and "Unicode" in reply.json()["error"], (path, reply.status)
    reply = api.post(url + "api/validate", data=b"x" * (server.MAX_JSON_BYTES + 1),
                     headers={"Content-Type": "application/json"})
    assert reply.status == 413, reply.status


def oversized_cell_workbook(book):
    """A workbook the Builder itself refuses to write, so openpyxl writes it."""
    import io

    from openpyxl import Workbook

    out = Workbook()
    out.remove(out.active)
    for name, rows in book.items():
        sheet = out.create_sheet(name)
        for row in rows:
            sheet.append(row)
    buffer = io.BytesIO()
    out.save(buffer)
    return buffer.getvalue()


def large_book():
    """1,115 distinct stops and 128 trips: 149,564 cells that validate without errors."""
    book = sample()
    stops, times = [book["Stops"][0]], [["Stop ID", "Stop"] + [f"Trip {i:02d}" for i in range(1, 129)]]
    for n in range(1115):
        stop, name = f"{n + 1:04d}", f"Stop {n + 1}"
        stops.append([stop, name, f"{52 + n / 10000:.4f}", "21.0000"])
        times.append([stop, name] + [f"{5 + n // 60:02d}:{n % 60:02d}"] * 128)
    book["Stops"], book["Times"] = stops, times
    return book


def large(page, url, label):
    errors = watch(page)
    page.goto(url)
    book = large_book()
    cells = sum(len(row) for rows in book.values() for row in rows)
    assert 149_000 <= cells <= 150_000, cells
    data = xlsx(book)
    page.evaluate("""() => {window.start=window.last=performance.now();window.gap=0;
        window.tick=setInterval(()=>{let now=performance.now();gap=Math.max(gap,now-last);last=now},16)}""")
    drop_ok(page, data, timeout=LARGE_TOTAL_MS)
    timing = page.evaluate("""() => {clearInterval(tick);return {totalMs:Math.round(performance.now()-start),
        worstTickMs:Math.round(Math.max(gap,performance.now()-last))}}""")
    started = time.monotonic()
    page.locator("#btn-next").click()
    expect(page.locator("#btn-next")).to_have_text("Review export", timeout=LARGE_TOTAL_MS)
    timing["validateMs"] = round((time.monotonic() - started) * 1000)
    page.locator("#btn-next").click()
    expect(page.locator("#btn-next")).to_have_text("Download ZIP", timeout=LARGE_TOTAL_MS)
    started = time.monotonic()
    with page.expect_download(timeout=LARGE_TOTAL_MS) as download:
        page.locator("#btn-next").click()
    path = OUT / f"{label}-large.zip"
    download.value.save_as(path)
    timing["exportMs"] = round((time.monotonic() - started) * 1000)
    assert path.read_bytes() == engine.build_zip(book)
    path.unlink()
    print(label, "cells", cells, timing, flush=True)
    assert timing["totalMs"] <= LARGE_TOTAL_MS and timing["worstTickMs"] <= LARGE_GAP_MS, timing
    assert not errors, errors
    return {"cells": cells, **timing}


# ---------------------------------------------------------------------------
def run(pw, name, url):
    browser = getattr(pw, name).launch(channel=CHANNEL if name == "chromium" else None)
    result = RESULTS[name] = {"version": browser.version, "checks": {}}
    phone = dict(pw.devices[PHONES[name]]) if name in PHONES else {
        "viewport": {"width": 390, "height": 844}, "has_touch": True}
    phone.pop("default_browser_type", None)
    profiles = {
        "desktop": {"viewport": {"width": 1366, "height": 844}},
        "narrow": {"viewport": {"width": 390, "height": 844}},
        "phone": phone,
    }
    failures = []

    def check(label, options, body):
        context = browser.new_context(**options) if options is not None else None
        page = context.new_page() if context else None
        try:
            result["checks"][label] = body(page) or "PASS"
            print(name, label, "PASS", flush=True)
        except Exception as error:  # Keep going so the report covers every check.
            traceback.print_exc()
            result["checks"][label] = f"FAIL: {error}"
            failures.append(f"{name} {label}")
            if page:
                try:
                    shot(page, f"FAIL-{name}-{label}.png", full_page=True)
                except Exception:
                    pass
        finally:
            if context:
                context.close()

    hashes = {}
    for label, options in profiles.items():
        def pointer(page, label=label, options=options):
            hashes[label] = flow(page, url, f"{name}-{label}", bool(options.get("has_touch")))
            return hashes[label]
        check(label, options, pointer)
    check("keyboard", profiles["desktop"], lambda page: keyboard(page, url, f"{name}-keyboard", hashes["desktop"]))
    check("agency-midnight", None, lambda _: midnight(browser, url))
    check("invalid-input", profiles["narrow"], lambda page: invalid(page, url))
    check("large-import", profiles["desktop"], lambda page: large(page, url, name))
    browser.close()
    return failures, set(hashes.values())


def main(names):
    OUT.mkdir(parents=True, exist_ok=True)
    failures, hashes = [], set()
    with server.bind_local_server(0, engine_module=engine) as local, sync_playwright() as pw:
        threading.Thread(target=local.serve_forever, daemon=True).start()
        url = f"http://127.0.0.1:{local.server_port}/"
        try:
            for name in names:
                try:
                    failed, found = run(pw, name, url)
                    failures += failed
                    hashes |= found
                except Exception as error:
                    traceback.print_exc()
                    RESULTS.setdefault(name, {})["error"] = str(error)
                    failures.append(name)
        finally:
            local.shutdown()
            report = {"platform": sys.platform, "large_limits_ms": [LARGE_TOTAL_MS, LARGE_GAP_MS],
                      "zip_sha256": sorted(hashes), "browsers": RESULTS}
            (OUT / "report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    if len(hashes) != 1:
        failures.append(f"browsers disagree on the ZIP: {sorted(hashes)}")
    print("FAILED " + ", ".join(failures) if failures else f"ALL PASS {', '.join(names)}", flush=True)
    return 1 if failures else 0


if __name__ == "__main__":
    os.environ.setdefault("TRANSITLENS_QUIET", "1")
    sys.exit(main(sys.argv[1:] or ["chromium", "firefox", "webkit"]))
