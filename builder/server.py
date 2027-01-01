"""Local-only HTTP server for the TransitLens GTFS Builder.

Serves only whitelisted UI assets and sample workbooks, enforces request size
limits and strict same-origin / localhost checks on API endpoints, and delegates
parsing, validation, and GTFS ZIP generation to ``builder/engine.py``. Uploaded
workbook data stays in memory, except that the optional comparison in
``builder/impact.py`` uses temporary files and deletes them before replying.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import socket
import sys
import time
import unicodedata
import zipfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit
from xml.sax.saxutils import escape

BUILDER_DIR = Path(__file__).resolve().parent
if str(BUILDER_DIR) not in sys.path:
    sys.path.insert(0, str(BUILDER_DIR))

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
MAX_UPLOAD_BYTES = 8 * 1024 * 1024  # 8 MiB (matches builder/engine.py)
MAX_JSON_BYTES = 10 * 1024 * 1024  # 10 MiB

# A rejected request is read and thrown away up to these bounds before replying.
DISCARD_MAX_BYTES = 2 * MAX_JSON_BYTES
DISCARD_TIMEOUT_SECONDS = 1.0

# Mirror builder/engine.py so oversized workbooks are refused before any work.
MAX_ROWS = 10_001  # Includes the header.
MAX_COLUMNS = 130  # 128 trips, plus stop ID and name.
MAX_CELLS = 150_000
MAX_TEXT = 4096

XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

# Used only when an engine does not declare REQUIRED_SHEETS and OPTIONAL_SHEETS.
EXPECTED_SHEETS = ("Agency", "Stops", "Routes", "Service dates", "Times")
OPTIONAL_SHEETS = ("Trips", "Calendar")
SKIPPED_STOP = "-"  # In Times: this trip does not serve the stop.

STATIC_WHITELIST: dict[str, tuple[str, str, str | None]] = {
    "/": ("index.html", "text/html; charset=utf-8", None),
    "/index.html": ("index.html", "text/html; charset=utf-8", None),
    "/styles.css": ("styles.css", "text/css; charset=utf-8", None),
    "/app.js": ("app.js", "application/javascript; charset=utf-8", None),
    "/Demo.xlsx": (
        "Demo.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        'attachment; filename="Demo.xlsx"',
    ),
    "/Example.xlsx": (
        "Example.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        'attachment; filename="Example.xlsx"',
    ),
    "/Network.xlsx": ("Network.xlsx", XLSX_CONTENT_TYPE, 'attachment; filename="Network.xlsx"'),
}

SAMPLE_WHITELIST = {"Demo.xlsx", "Example.xlsx", "Network.xlsx"}

CSP_HEADER = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self'; "
    "img-src 'self' data:; "
    "font-src 'self'; "
    "connect-src 'self'; "
    "form-action 'self'; "
    "frame-ancestors 'none'; "
    "base-uri 'none'"
)


def _load_engine() -> Any:
    """Import ``engine`` dynamically so server works regardless of CWD."""
    try:
        import engine  # type: ignore[import-not-found]

        return engine
    except ImportError as exc:
        raise RuntimeError(
            "Backend module builder/engine.py is not available yet."
        ) from exc


def sanitize_filename(raw: str, fallback: str = "workbook.xlsx") -> str:
    """Return a safe display filename stripped of path components."""
    if not raw:
        return fallback
    name = unquote(raw).replace("\\", "/").split("/")[-1].strip()
    name = re.sub(r"[\x00-\x1f\x7f<>:\"|?*]", "_", name)
    return name[:120] if name else fallback


def _slug(text: str, limit: int = 32) -> str:
    ascii_text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii")
    return re.sub(r"[^A-Za-z0-9_-]+", "-", ascii_text)[:limit].strip("-_").lower()


def _source_slug(filename: str) -> str:
    """Slug of the source workbook name, ignoring our own "-corrected-<hash>" suffix."""
    stem = re.sub(r"\.xlsx$", "", sanitize_filename(filename, ""), flags=re.IGNORECASE)
    stem = re.sub(r"-corrected-[0-9a-f]{8}(?: ?\(\d+\))?$", "", stem)
    return _slug(stem)


def compute_zip_filename(
    workbook: dict[str, list[list[str]]],
    source_filename: str = "",
    zip_bytes: bytes | None = None,
) -> str:
    """Build a safe ASCII GTFS zip filename.

    With a source filename and the ZIP bytes the name also carries the workbook
    name and a short content hash, so different feeds never share a name while
    the same feed always gets the same one.
    """
    routes = _non_empty_data_rows(workbook.get("Routes") or [])
    if len(routes) > 1:
        route = f"{len(routes)}-routes"
    else:
        route = _slug(str(routes[0][1])) if routes and len(routes[0]) >= 2 else ""
    parts = ["transitlens", _source_slug(source_filename), route]
    if source_filename and zip_bytes is not None:
        parts.append(hashlib.sha256(zip_bytes).hexdigest()[:8])
    parts = [part for part in parts if part]
    return f"{'-'.join(parts) if len(parts) > 1 else 'transitlens-gtfs'}.zip"


def compute_xlsx_filename(workbook: dict[str, list[list[str]]], source_filename: str = "") -> str:
    digest = hashlib.sha256(json.dumps(workbook, sort_keys=True).encode("utf-8")).hexdigest()[:8]
    return f"{_source_slug(source_filename) or 'workbook'}-corrected-{digest}.xlsx"


def _trimmed(rows: list[list[str]]) -> list[list[str]]:
    """Drop trailing empty cells and rows, exactly as the engine does on import."""
    trimmed = []
    for row in rows:
        end = len(row)
        while end and row[end - 1] == "":
            end -= 1
        trimmed.append(row[:end])
    while len(trimmed) > 1 and not trimmed[-1]:
        trimmed.pop()
    return trimmed


def _column_letters(index: int) -> str:
    letters = ""
    while index:
        index, rest = divmod(index - 1, 26)
        letters = chr(65 + rest) + letters
    return letters


_SML_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_PKG_NS = "http://schemas.openxmlformats.org/package/2006"
_XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
_SML_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml"
# Cell styles: 0 default, 1 text, 2 text that must never be read as a formula, 3 header.
_STYLES_XML = (
    f'{_XML_HEAD}<styleSheet xmlns="{_SML_NS}">'
    '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>'
    '<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
    '<fills count="2"><fill><patternFill patternType="none"/></fill>'
    '<fill><patternFill patternType="gray125"/></fill></fills>'
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    '<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
    '<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" quotePrefix="1"/>'
    '<xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1"/>'
    '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
    '</styleSheet>'
)


def _worksheet_xml(name: str, rows: list[list[str]]) -> str:
    widths: list[int] = []
    body: list[str] = []
    for r, row in enumerate(rows, 1):
        cells: list[str] = []
        for c, text in enumerate(row, 1):
            if c > len(widths):
                widths.append(14)
            if text == "":
                continue
            ref = f"{_column_letters(c)}{r}"
            if re.search(r"[^\t\n\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]", text):
                raise ValueError(f"{name}!{ref} contains a character Excel cannot store.")
            if re.search(r"_x[0-9A-Fa-f]{4}_", text):
                # Excel would show such text as one decoded character.
                raise ValueError(f"{name}!{ref} contains an Excel escape sequence such as _x0041_.")
            widths[c - 1] = min(max(widths[c - 1], len(text) + 4), 60)
            style = 3 if r == 1 else 2 if text[0] in "=+-@" else 1
            cells.append(
                f'<c r="{ref}" s="{style}" t="inlineStr"><is><t xml:space="preserve">{escape(text)}</t></is></c>'
            )
        body.append(f'<row r="{r}">{"".join(cells)}</row>')
    cols = "".join(
        f'<col min="{i}" max="{i}" width="{width}" style="1" customWidth="1"/>' for i, width in enumerate(widths, 1)
    )
    return (
        f'{_XML_HEAD}<worksheet xmlns="{_SML_NS}"><sheetViews><sheetView workbookViewId="0">'
        '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
        f'{f"<cols>{cols}</cols>" if cols else ""}<sheetData>{"".join(body)}</sheetData></worksheet>'
    )


def build_corrected_xlsx(workbook: dict[str, list[list[str]]], engine: Any) -> bytes:
    """Write the workbook as literal text cells and prove it re-imports unchanged.

    Every cell is stored as a string with the Text format: IDs keep leading
    zeros, times such as 24:10 stay as typed, and values starting with "=" are
    never formulas. The package is written here because openpyxl spools
    worksheets through temporary files, and workbook data must not reach disk.
    """
    required = tuple(getattr(engine, "REQUIRED_SHEETS", EXPECTED_SHEETS))
    optional = tuple(getattr(engine, "OPTIONAL_SHEETS", OPTIONAL_SHEETS))
    if not set(required) <= set(workbook) <= {*required, *optional}:
        raise ValueError(
            f"Expected these worksheets: {', '.join(required)}; optionally also {' and '.join(optional)}."
        )

    book = {name: _trimmed(workbook[name]) for name in (*required, *optional) if name in workbook}
    numbers = range(1, len(book) + 1)
    parts = {
        "[Content_Types].xml": (
            f'<Types xmlns="{_PKG_NS}/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            f'<Override PartName="/xl/workbook.xml" ContentType="{_SML_TYPE}.sheet.main+xml"/>'
            f'<Override PartName="/xl/styles.xml" ContentType="{_SML_TYPE}.styles+xml"/>'
            + "".join(
                f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="{_SML_TYPE}.worksheet+xml"/>'
                for i in numbers
            )
            + "</Types>"
        ),
        "_rels/.rels": (
            f'<Relationships xmlns="{_PKG_NS}/relationships">'
            f'<Relationship Id="rId1" Type="{_REL_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>'
        ),
        "xl/workbook.xml": (
            f'<workbook xmlns="{_SML_NS}" xmlns:r="{_REL_NS}"><sheets>'
            + "".join(f'<sheet name="{name}" sheetId="{i}" r:id="rId{i}"/>' for i, name in enumerate(book, 1))
            + "</sheets></workbook>"
        ),
        "xl/_rels/workbook.xml.rels": (
            f'<Relationships xmlns="{_PKG_NS}/relationships">'
            + "".join(
                f'<Relationship Id="rId{i}" Type="{_REL_NS}/worksheet" Target="worksheets/sheet{i}.xml"/>'
                for i in numbers
            )
            + f'<Relationship Id="rId{len(book) + 1}" Type="{_REL_NS}/styles" Target="styles.xml"/></Relationships>'
        ),
        "xl/styles.xml": _STYLES_XML,
    }
    for i, (name, rows) in enumerate(book.items(), 1):
        parts[f"xl/worksheets/sheet{i}.xml"] = _worksheet_xml(name, rows)

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, xml in parts.items():
            entry = zipfile.ZipInfo(path, date_time=(1980, 1, 1, 0, 0, 0))
            entry.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(entry, xml if xml.startswith("<?xml") else _XML_HEAD + xml)
    data = buffer.getvalue()

    if engine.parse_xlsx(data) != book:
        raise ValueError("The workbook could not be stored in Excel format unchanged.")
    return data


def collect_warnings(engine: Any, workbook: dict[str, list[list[str]]]) -> list[dict[str, str]] | None:
    """Return nonblocking plausibility warnings, or None when they could not be computed."""
    check = getattr(engine, "plausibility_warnings", None)
    if check is None:
        return None
    try:
        return [
            {key: str(item[key]) for key in ("sheet", "cell", "code", "message")}
            for item in check(workbook)
        ]
    except Exception as exc:  # A warning must never block validation or export.
        print(f"Plausibility warnings unavailable: {type(exc).__name__}", file=sys.stderr, flush=True)
        return None


def normalize_workbook_payload(raw: Any) -> dict[str, list[list[str]]]:
    """Validate and normalize a JSON workbook payload into dict[str, list[list[str]]]."""
    if not isinstance(raw, dict):
        raise ValueError("Workbook payload must be a JSON object mapping sheet names to rows.")
    if len(raw) > 50:
        raise ValueError("Workbook payload contains too many sheets.")
    normalized: dict[str, list[list[str]]] = {}
    cell_count = 0
    for sheet_name, rows in raw.items():
        if not isinstance(sheet_name, str) or not sheet_name.strip():
            raise ValueError("Every sheet name must be a non-empty string.")
        if not isinstance(rows, list):
            raise ValueError(f"Sheet '{sheet_name}' must be a list of rows.")
        if len(rows) > MAX_ROWS:
            raise ValueError(f"Sheet '{sheet_name}' exceeds {MAX_ROWS - 1:,} data rows.")
        clean_rows: list[list[str]] = []
        for row_idx, row in enumerate(rows):
            if not isinstance(row, list):
                raise ValueError(f"Sheet '{sheet_name}' row {row_idx + 1} must be a list of cells.")
            if len(row) > MAX_COLUMNS:
                raise ValueError(f"Sheet '{sheet_name}' row {row_idx + 1} exceeds {MAX_COLUMNS} columns.")
            cell_count += len(row)
            if cell_count > MAX_CELLS:
                raise ValueError(f"The workbook exceeds {MAX_CELLS:,} cells.")
            clean_row: list[str] = []
            for cell in row:
                if cell is None:
                    clean_row.append("")
                elif isinstance(cell, (str, int, float, bool)):
                    clean_row.append(str(cell))
                else:
                    raise ValueError(
                        f"Sheet '{sheet_name}' row {row_idx + 1} contains a non-scalar cell value."
                    )
            clean_rows.append(clean_row)
        normalized[sheet_name] = clean_rows
    return normalized


def summarize_workbook(workbook: dict[str, list[list[str]]]) -> dict[str, Any]:
    """Compute real, non-hardcoded metadata from the parsed workbook."""
    agency_rows = _non_empty_data_rows(workbook.get("Agency", []))
    stop_rows = _non_empty_data_rows(workbook.get("Stops", []))
    route_rows = _non_empty_data_rows(workbook.get("Routes", []))
    date_rows = _non_empty_data_rows(workbook.get("Service dates", []))
    times_sheet = workbook.get("Times", [])
    times_header = times_sheet[0] if times_sheet else []
    times_rows = _non_empty_data_rows(times_sheet)

    trip_headers = [h for h in times_header[2:] if str(h).strip() != ""] if len(times_header) > 2 else []
    trip_count = len(trip_headers)

    stop_time_count = skipped_stop_count = 0
    for row in times_rows:
        for col_idx in range(2, 2 + trip_count):
            val = _cell(row, col_idx)
            if val == SKIPPED_STOP:
                skipped_stop_count += 1
            elif val != "":
                stop_time_count += 1

    agency_name = agency_rows[0][1].strip() if agency_rows and len(agency_rows[0]) > 1 else ""
    agency_tz = agency_rows[0][3].strip() if agency_rows and len(agency_rows[0]) > 3 else ""
    route_short_name = route_rows[0][1].strip() if route_rows and len(route_rows[0]) > 1 else ""
    route_id = route_rows[0][0].strip() if route_rows and len(route_rows[0]) > 0 else ""
    listed_dates = [row for row in date_rows if _cell(row, 1)]
    # Several services may run on the same day: list each added date once.
    service_dates = sorted({_cell(row, 1) for row in listed_dates if _cell(row, 2) != "2"})
    calendar_rows = _non_empty_data_rows(workbook.get("Calendar", []))
    routes, services = _summarize_assignments(workbook, trip_headers)
    period = sorted(
        value
        for value in (*service_dates, *(_cell(row, col) for row in calendar_rows for col in (8, 9)))
        if re.fullmatch(r"[0-9]{8}", value)
    )

    mapped_sheets = [s for s in (*EXPECTED_SHEETS, *OPTIONAL_SHEETS) if s in workbook]
    expected_count = len(EXPECTED_SHEETS) + sum(s in workbook for s in OPTIONAL_SHEETS)

    return {
        "sheetCount": len(workbook),
        "mappedSheetCount": len(mapped_sheets),
        "expectedSheetCount": expected_count,
        "agencyCount": len(agency_rows),
        "agencyName": agency_name,
        "agencyTimezone": agency_tz,
        "stopCount": len(stop_rows),
        "routeCount": len(route_rows),
        "routeId": route_id,
        "routeShortName": route_short_name,
        "routes": routes,
        "serviceDateCount": len(listed_dates),
        "serviceDates": service_dates,
        "calendarCount": len(calendar_rows),
        "services": services,
        "servicePeriod": [period[0], period[-1]] if period else None,
        "tripCount": trip_count,
        "tripNames": trip_headers,
        "timesRowCount": len(times_rows),
        "tripAssignmentCount": len(_non_empty_data_rows(workbook.get("Trips", []))),
        "stopTimeCount": stop_time_count,
        "skippedStopCount": skipped_stop_count,
        "zipFilename": compute_zip_filename(workbook),
    }


def _cell(row: list[str], index: int) -> str:
    return str(row[index]).strip() if index < len(row) else ""


def _summarize_assignments(
    workbook: dict[str, list[list[str]]], trip_names: list[str]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Describe each route and service, with the number of Times trips that use it.

    The workbook may still contain errors, so unknown IDs are ignored here.
    """
    routes: dict[str, dict[str, Any]] = {}
    for row in _non_empty_data_rows(workbook.get("Routes", [])):
        routes.setdefault(_cell(row, 0), {"id": _cell(row, 0), "shortName": _cell(row, 1), "tripCount": 0})

    services: dict[str, dict[str, Any]] = {}

    def service(service_id: str) -> dict[str, Any]:
        return services.setdefault(service_id, {
            "id": service_id, "weekdays": None, "startDate": "", "endDate": "",
            "addedDates": 0, "removedDates": 0, "tripCount": 0,
        })

    for row in _non_empty_data_rows(workbook.get("Calendar", [])):
        service(_cell(row, 0)).update(
            weekdays=[_cell(row, col) == "1" for col in range(1, 8)],
            startDate=_cell(row, 8),
            endDate=_cell(row, 9),
        )
    for row in _non_empty_data_rows(workbook.get("Service dates", [])):
        service(_cell(row, 0))["removedDates" if _cell(row, 2) == "2" else "addedDates"] += 1

    if "Trips" in workbook:
        names = set(trip_names)
        assignments = [
            (_cell(row, 1), _cell(row, 2))
            for row in _non_empty_data_rows(workbook["Trips"])
            if _cell(row, 0) in names
        ]
    else:  # One route and one service, shared by every trip.
        assignments = [(next(iter(routes), ""), next(iter(services), ""))] * len(trip_names)
    for route_id, service_id in assignments:
        if route_id in routes:
            routes[route_id]["tripCount"] += 1
        if service_id in services:
            services[service_id]["tripCount"] += 1
    return list(routes.values()), list(services.values())


def _non_empty_data_rows(sheet: list[list[str]]) -> list[list[str]]:
    if len(sheet) <= 1:
        return []
    return [row for row in sheet[1:] if any(str(c).strip() != "" for c in row)]


def inspect_gtfs_zip(zip_bytes: bytes) -> dict[str, Any]:
    """Inspect generated GTFS ZIP bytes in memory to report real file stats."""
    files_info: list[dict[str, Any]] = []
    with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
        for info in zf.infolist():
            raw = zf.read(info.filename)
            text = raw.decode("utf-8", errors="replace")
            lines = [ln for ln in text.splitlines() if ln.strip() != ""]
            row_count = max(0, len(lines) - 1)
            files_info.append(
                {
                    "name": info.filename,
                    "bytes": len(raw),
                    "rows": row_count,
                }
            )
    return {
        "totalBytes": len(zip_bytes),
        "fileCount": len(files_info),
        "files": files_info,
    }


def _is_allowed_host(host_header: str | None, server_port: int) -> bool:
    if not host_header:
        return False
    allowed = {
        f"127.0.0.1:{server_port}",
        f"localhost:{server_port}",
    }
    if server_port == 80:
        allowed.update({"127.0.0.1", "localhost"})
    return host_header.strip().lower() in allowed


def _is_allowed_origin(origin_header: str | None, server_port: int) -> bool:
    if not origin_header:
        return True
    allowed = {
        f"http://127.0.0.1:{server_port}",
        f"http://localhost:{server_port}",
    }
    return origin_header.strip().lower() in allowed


class BuilderHTTPServer(ThreadingHTTPServer):
    """Threaded localhost server holding configuration and base directory."""

    # On Windows SO_REUSEADDR allows dual-binding the same port, which would
    # break fallback port detection. Disable reuse on Windows.
    allow_reuse_address = os.name != "nt"

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_class: type[BaseHTTPRequestHandler],
        *,
        base_dir: Path = BUILDER_DIR,
        engine_module: Any | None = None,
        max_upload_bytes: int = MAX_UPLOAD_BYTES,
        max_json_bytes: int = MAX_JSON_BYTES,
    ) -> None:
        self.base_dir = base_dir.resolve()
        self.engine_module = engine_module
        self.max_upload_bytes = max_upload_bytes
        self.max_json_bytes = max_json_bytes
        super().__init__(server_address, handler_class)

    def get_engine(self) -> Any:
        if self.engine_module is not None:
            return self.engine_module
        return _load_engine()


class BuilderRequestHandler(BaseHTTPRequestHandler):
    """HTTP handler for TransitLens GTFS Builder UI, whitelisted samples, and API."""

    protocol_version = "HTTP/1.1"
    # Send headers and body in one write: on Windows a separate body write right
    # before closing was occasionally never delivered to the client.
    wbufsize = 64 * 1024
    server: BuilderHTTPServer  # type: ignore[assignment]

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        if os.environ.get("TRANSITLENS_QUIET") == "1":
            return
        super().log_message(format, *args)

    # ------------------------------------------------------------------
    # Security & response helpers
    # ------------------------------------------------------------------
    def _send_common_headers(self, *, no_store: bool = False) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP_HEADER)
        if no_store:
            self.send_header("Cache-Control", "no-store")

    def _send_json(
        self,
        status: HTTPStatus,
        payload: dict[str, Any],
        *,
        close_connection: bool = False,
    ) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        if close_connection:
            self.close_connection = True
            self._discard_body()
        self.send_response(int(status))
        self._send_common_headers(no_store=True)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

    def _discard_body(self) -> None:
        """Throw away an unread request body so that the reply is not lost.

        Windows resets a connection closed with unread input, and the client may
        then never see the error. Nothing is kept, and both size and time are bounded.
        """
        try:
            remaining = min(int(self.headers.get("Content-Length", "0")), DISCARD_MAX_BYTES)
        except ValueError:
            return
        previous_timeout = self.connection.gettimeout()
        deadline = time.monotonic() + DISCARD_TIMEOUT_SECONDS
        try:
            while remaining > 0:
                self.connection.settimeout(max(deadline - time.monotonic(), 0.001))
                chunk = self.rfile.read1(min(remaining, 65536))
                if not chunk or time.monotonic() >= deadline:
                    break
                remaining -= len(chunk)
        except OSError:
            pass  # Slow or gone client: reply anyway and close.
        finally:
            self.connection.settimeout(previous_timeout)

    def _send_bytes(
        self,
        status: HTTPStatus,
        body: bytes,
        content_type: str,
        *,
        disposition: str | None = None,
        no_store: bool = False,
        extra_headers: dict[str, str] | None = None,
    ) -> None:
        self.send_response(int(status))
        self._send_common_headers(no_store=no_store)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if disposition:
            self.send_header("Content-Disposition", disposition)
        if extra_headers:
            for k, v in extra_headers.items():
                self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _check_local_origin(self, *, require_same_origin_api: bool = False) -> bool:
        port = self.server.server_port
        host = self.headers.get("Host")
        if not _is_allowed_host(host, port):
            self._send_json(
                HTTPStatus.FORBIDDEN,
                {"error": "Rejected: invalid Host header for local server."},
                close_connection=True,
            )
            return False

        origin = self.headers.get("Origin")
        if origin is not None and not _is_allowed_origin(origin, port):
            self._send_json(
                HTTPStatus.FORBIDDEN,
                {"error": "Rejected: cross-origin requests are not allowed."},
                close_connection=True,
            )
            return False

        sec_fetch_site = self.headers.get("Sec-Fetch-Site")
        if require_same_origin_api and sec_fetch_site is not None:
            if sec_fetch_site.strip().lower() not in {"same-origin", "none"}:
                self._send_json(
                    HTTPStatus.FORBIDDEN,
                    {"error": "Rejected: cross-site API request blocked."},
                    close_connection=True,
                )
                return False

        return True

    def _read_bounded_body(self, max_bytes: int) -> bytes | None:
        length_header = self.headers.get("Content-Length")
        if length_header is None:
            self._send_json(
                HTTPStatus.LENGTH_REQUIRED,
                {"error": "Content-Length header is required."},
                close_connection=True,
            )
            return None
        try:
            content_length = int(length_header)
        except ValueError:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Invalid Content-Length header."},
                close_connection=True,
            )
            return None
        if content_length < 0:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Invalid negative Content-Length header."},
                close_connection=True,
            )
            return None
        if content_length > max_bytes:
            self._send_json(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                {
                    "error": (
                        f"Request exceeds the {max_bytes // (1024 * 1024)} MB local size limit."
                    )
                },
                close_connection=True,
            )
            return None
        if content_length == 0:
            return b""
        data = self.rfile.read(content_length)
        if len(data) > max_bytes:
            self._send_json(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                {"error": "Request body exceeds local size limit."},
                close_connection=True,
            )
            return None
        return data

    def _read_workbook_payload(self) -> tuple[Any, dict[str, list[list[str]]], str] | None:
        """Read ``{"workbook": ..., "filename": ...}``; reply and return None on failure."""
        request = self._read_workbook_request(self.server.max_json_bytes)
        if request is None:
            return None
        engine, workbook, payload = request
        filename = payload.get("filename")
        return engine, workbook, sanitize_filename(filename, "") if isinstance(filename, str) else ""

    def _read_workbook_request(
        self, max_bytes: int
    ) -> tuple[Any, dict[str, list[list[str]]], dict[str, Any]] | None:
        """Read a JSON object with a workbook; reply and return None on failure."""
        body = self._read_bounded_body(max_bytes)
        if body is None:
            return None
        try:
            payload = json.loads(body.decode("utf-8"))
            # JSON escapes can encode lone surrogates even in a valid UTF-8 body.
            if b"\\u" in body:
                json.dumps(payload, ensure_ascii=False).encode("utf-8")
        except UnicodeEncodeError:
            if self.path == "/api/export-xlsx":
                self._send_json(HTTPStatus.UNPROCESSABLE_ENTITY, {"error": "Workbook not created. Invalid Unicode."})
            else:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid Unicode."})
            return None
        except (ValueError, RecursionError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body."})
            return None
        if not isinstance(payload, dict) or "workbook" not in payload:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Request body must be a JSON object with a 'workbook' field."},
            )
            return None
        try:
            workbook = normalize_workbook_payload(payload["workbook"])
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return None
        try:
            engine = self.server.get_engine()
        except RuntimeError as exc:
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
            return None
        return engine, workbook, payload

    # ------------------------------------------------------------------
    # HTTP Methods
    # ------------------------------------------------------------------
    def do_OPTIONS(self) -> None:
        self._send_json(
            HTTPStatus.FORBIDDEN,
            {"error": "Cross-origin preflight requests are not permitted."},
            close_connection=True,
        )

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        parsed = urlsplit(self.path)
        route = parsed.path

        if route.startswith("/api/"):
            if not self._check_local_origin(require_same_origin_api=True):
                return
            if route == "/api/health":
                self._handle_health()
                return
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown API endpoint."})
            return

        if not self._check_local_origin(require_same_origin_api=False):
            return

        if route not in STATIC_WHITELIST:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found."})
            return

        filename, content_type, disposition = STATIC_WHITELIST[route]
        target = (self.server.base_dir / filename).resolve()
        if target.parent != self.server.base_dir or not target.is_file():
            self._send_json(
                HTTPStatus.NOT_FOUND,
                {"error": f"File '{filename}' is not available on this server."},
            )
            return

        data = target.read_bytes()
        self._send_bytes(
            HTTPStatus.OK,
            data,
            content_type,
            disposition=disposition,
            no_store=(filename.endswith(".html") or filename.endswith(".js") or filename.endswith(".css")),
        )

    def do_POST(self) -> None:
        parsed = urlsplit(self.path)
        route = parsed.path

        if not self._check_local_origin(require_same_origin_api=True):
            return

        if route == "/api/parse":
            self._handle_parse()
        elif route == "/api/load-sample":
            self._handle_load_sample()
        elif route == "/api/validate":
            self._handle_validate()
        elif route == "/api/export":
            self._handle_export()
        elif route == "/api/export-xlsx":
            self._handle_export_xlsx()
        elif route == "/api/compare":
            self._handle_compare()
        else:
            # Close: the unread body must not be parsed as the next request.
            self._send_json(
                HTTPStatus.NOT_FOUND, {"error": "Unknown API endpoint."}, close_connection=True
            )

    # ------------------------------------------------------------------
    # API Handlers
    # ------------------------------------------------------------------
    def _handle_health(self) -> None:
        engine_ready = True
        engine_error = None
        try:
            self.server.get_engine()
        except RuntimeError as exc:
            engine_ready = False
            engine_error = str(exc)

        samples = {
            name: (self.server.base_dir / name).is_file()
            for name in sorted(SAMPLE_WHITELIST)
        }
        self._send_json(
            HTTPStatus.OK,
            {
                "status": "ok",
                "engineReady": engine_ready,
                "engineError": engine_error,
                "samples": samples,
                "maxUploadBytes": self.server.max_upload_bytes,
                "limits": {
                    "dataRows": MAX_ROWS - 1,
                    "trips": MAX_COLUMNS - 2,
                    "cells": MAX_CELLS,
                    "cellCharacters": MAX_TEXT,
                },
            },
        )

    def _parse_and_respond(self, raw_bytes: bytes, filename: str) -> None:
        if not raw_bytes:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Uploaded file is empty. Please choose a valid .xlsx workbook."},
            )
            return

        try:
            engine = self.server.get_engine()
        except RuntimeError as exc:
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
            return

        try:
            workbook = engine.parse_xlsx(raw_bytes)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return
        except Exception as exc:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": f"Unable to read workbook: {exc}"},
            )
            return

        # Every later edit is sent back as JSON, so refuse now what could not be validated then.
        if len(json.dumps({"workbook": workbook}, ensure_ascii=False).encode("utf-8")) > self.server.max_json_bytes:
            self._send_json(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                {"error": "The workbook holds too much text to edit here. Split it into smaller workbooks."},
            )
            return

        try:
            issues = engine.validate(workbook)
        except Exception as exc:
            self._send_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"error": f"Validation error: {exc}"},
            )
            return

        gtfs_preview = None
        summary = summarize_workbook(workbook)
        if not issues:
            try:
                zip_bytes = engine.build_zip(workbook)
                gtfs_preview = inspect_gtfs_zip(zip_bytes)
                summary["zipFilename"] = compute_zip_filename(workbook, filename, zip_bytes)
            except ValueError:
                gtfs_preview = None

        self._send_json(
            HTTPStatus.OK,
            {
                "filename": filename,
                "workbook": workbook,
                "sheetOrder": list(workbook.keys()),
                "issues": issues,
                "warnings": collect_warnings(engine, workbook),
                "valid": len(issues) == 0,
                "summary": summary,
                "gtfsPreview": gtfs_preview,
            },
        )

    def _handle_parse(self) -> None:
        body = self._read_bounded_body(self.server.max_upload_bytes)
        if body is None:
            return
        filename = sanitize_filename(self.headers.get("X-Filename", ""), "uploaded.xlsx")
        self._parse_and_respond(body, filename)

    def _handle_load_sample(self) -> None:
        body = self._read_bounded_body(4096)
        if body is None:
            return
        try:
            payload = json.loads(body.decode("utf-8")) if body else {}
        except (ValueError, RecursionError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body."})
            return

        sample_name = payload.get("sample", "Demo.xlsx") if isinstance(payload, dict) else ""
        if not isinstance(sample_name, str) or sample_name not in SAMPLE_WHITELIST:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": f"Sample must be one of: {', '.join(sorted(SAMPLE_WHITELIST))}."},
            )
            return

        target = (self.server.base_dir / sample_name).resolve()
        if target.parent != self.server.base_dir or not target.is_file():
            self._send_json(
                HTTPStatus.NOT_FOUND,
                {"error": f"Sample workbook '{sample_name}' is not present in builder/."},
            )
            return

        self._parse_and_respond(target.read_bytes(), sample_name)

    def _handle_validate(self) -> None:
        payload = self._read_workbook_payload()
        if payload is None:
            return
        engine, workbook, filename = payload

        try:
            issues = engine.validate(workbook)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return
        except Exception as exc:
            self._send_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"error": f"Validation failed: {exc}"},
            )
            return

        gtfs_preview = None
        summary = summarize_workbook(workbook)
        if not issues:
            try:
                zip_bytes = engine.build_zip(workbook)
                gtfs_preview = inspect_gtfs_zip(zip_bytes)
                summary["zipFilename"] = compute_zip_filename(workbook, filename, zip_bytes)
            except ValueError as exc:
                self._send_json(
                    HTTPStatus.UNPROCESSABLE_ENTITY,
                    {
                        "error": str(exc),
                        "issues": issues,
                        "valid": False,
                        "summary": summary,
                    },
                )
                return

        self._send_json(
            HTTPStatus.OK,
            {
                "issues": issues,
                "warnings": collect_warnings(engine, workbook),
                "valid": len(issues) == 0,
                "summary": summary,
                "gtfsPreview": gtfs_preview,
            },
        )

    def _handle_export(self) -> None:
        payload = self._read_workbook_payload()
        if payload is None:
            return
        engine, workbook, filename = payload

        issues = engine.validate(workbook)
        if issues:
            self._send_json(
                HTTPStatus.UNPROCESSABLE_ENTITY,
                {
                    "error": f"Export blocked: {len(issues)} validation error(s) must be fixed first.",
                    "issues": issues,
                },
            )
            return

        try:
            zip_bytes = engine.build_zip(workbook)
        except ValueError as exc:
            self._send_json(
                HTTPStatus.UNPROCESSABLE_ENTITY,
                {"error": f"Export blocked: {exc}"},
            )
            return

        zip_name = compute_zip_filename(workbook, filename, zip_bytes)
        self._send_bytes(
            HTTPStatus.OK,
            zip_bytes,
            "application/zip",
            disposition=f'attachment; filename="{zip_name}"',
            no_store=True,
            extra_headers={"X-GTFS-Filename": zip_name},
        )

    def _handle_export_xlsx(self) -> None:
        """Download the edited workbook, including while errors remain."""
        payload = self._read_workbook_payload()
        if payload is None:
            return
        engine, workbook, filename = payload
        try:
            xlsx_bytes = build_corrected_xlsx(workbook, engine)
        except ValueError as exc:
            self._send_json(
                HTTPStatus.UNPROCESSABLE_ENTITY,
                {"error": f"Corrected workbook not created: {exc}"},
            )
            return
        xlsx_name = compute_xlsx_filename(workbook, filename)
        self._send_bytes(
            HTTPStatus.OK,
            xlsx_bytes,
            XLSX_CONTENT_TYPE,
            disposition=f'attachment; filename="{xlsx_name}"',
            no_store=True,
            extra_headers={"X-Workbook-Filename": xlsx_name},
        )

    def _handle_compare(self) -> None:
        """Compare the current workbook with an earlier feed on one service date."""
        import impact  # Optional feature: nothing else depends on it.

        # The workbook as for export, plus the earlier file as base64.
        request = self._read_workbook_request(self.server.max_json_bytes + impact.MAX_BASELINE_BASE64)
        if request is None:
            return
        engine, workbook, payload = request
        try:
            day, kind, baseline = impact.parse_request(payload)
            issues = engine.validate(workbook)
            if issues:
                raise impact.ImpactError(
                    f"Comparison blocked: {len(issues)} validation error(s) must be fixed first."
                )
            current_zip = engine.build_zip(workbook)
            result = impact.compare(impact.baseline_zip(engine, kind, baseline), current_zip, day)
        except impact.ImpactError as exc:
            self._send_json(HTTPStatus(exc.status), {"error": str(exc)})
            return
        except Exception as exc:
            print(f"Comparison failed: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": "The comparison failed."})
            return
        self._send_json(HTTPStatus.OK, result)


def bind_local_server(
    preferred_port: int = DEFAULT_PORT,
    *,
    base_dir: Path = BUILDER_DIR,
    engine_module: Any | None = None,
    fallback_range: int = 30,
) -> BuilderHTTPServer:
    """Bind strictly to 127.0.0.1 on ``preferred_port`` or the next available port."""
    ports_to_try = (
        [0]
        if preferred_port == 0
        else list(range(preferred_port, preferred_port + fallback_range)) + [0]
    )
    last_error: OSError | None = None
    for port in ports_to_try:
        try:
            return BuilderHTTPServer(
                (DEFAULT_HOST, port),
                BuilderRequestHandler,
                base_dir=base_dir,
                engine_module=engine_module,
            )
        except OSError as exc:
            last_error = exc
            continue
    raise RuntimeError(f"Could not bind local server on {DEFAULT_HOST}: {last_error}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run the TransitLens local GTFS Builder server."
    )
    parser.add_argument(
        "--port",
        type=int,
        default=int(os.environ.get("TRANSITLENS_PORT", DEFAULT_PORT)),
        help=f"Preferred localhost port (default: {DEFAULT_PORT}, falls back if busy).",
    )
    args = parser.parse_args(argv)

    server = bind_local_server(args.port)
    url = f"http://{DEFAULT_HOST}:{server.server_port}/"
    print(f"TransitLens GTFS Builder running at {url}", flush=True)
    print("Local mode only (127.0.0.1). No data is kept after you stop it. Press Ctrl+C to stop.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping TransitLens GTFS Builder...", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
