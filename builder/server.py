"""Local-only HTTP server for the TransitLens GTFS Builder.

Serves only whitelisted UI assets and sample workbooks, enforces request size
limits and strict same-origin / localhost checks on API endpoints, keeps all
uploaded workbook data strictly in memory, and delegates parsing, validation,
and GTFS ZIP generation to ``builder/engine.py``.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import socket
import sys
import zipfile
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit

BUILDER_DIR = Path(__file__).resolve().parent
if str(BUILDER_DIR) not in sys.path:
    sys.path.insert(0, str(BUILDER_DIR))

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8765
MAX_UPLOAD_BYTES = 8 * 1024 * 1024  # 8 MiB (matches builder/engine.py)
MAX_JSON_BYTES = 10 * 1024 * 1024  # 10 MiB

EXPECTED_SHEETS = ("Agency", "Stops", "Routes", "Service dates", "Times")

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
}

SAMPLE_WHITELIST = {"Demo.xlsx", "Example.xlsx"}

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


def compute_zip_filename(workbook: dict[str, list[list[str]]]) -> str:
    """Build a safe ASCII GTFS zip filename from the Routes sheet."""
    routes = workbook.get("Routes") or []
    short_name = ""
    if len(routes) >= 2 and len(routes[1]) >= 2:
        short_name = str(routes[1][1]).strip()
    slug = re.sub(r"[^A-Za-z0-9_-]+", "-", short_name).strip("-_")
    if slug:
        return f"transitlens-{slug[:32].lower()}.zip"
    return "transitlens-gtfs.zip"


def normalize_workbook_payload(raw: Any) -> dict[str, list[list[str]]]:
    """Validate and normalize a JSON workbook payload into dict[str, list[list[str]]]."""
    if not isinstance(raw, dict):
        raise ValueError("Workbook payload must be a JSON object mapping sheet names to rows.")
    if len(raw) > 50:
        raise ValueError("Workbook payload contains too many sheets.")
    normalized: dict[str, list[list[str]]] = {}
    for sheet_name, rows in raw.items():
        if not isinstance(sheet_name, str) or not sheet_name.strip():
            raise ValueError("Every sheet name must be a non-empty string.")
        if not isinstance(rows, list):
            raise ValueError(f"Sheet '{sheet_name}' must be a list of rows.")
        clean_rows: list[list[str]] = []
        for row_idx, row in enumerate(rows):
            if not isinstance(row, list):
                raise ValueError(f"Sheet '{sheet_name}' row {row_idx + 1} must be a list of cells.")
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

    stop_time_count = 0
    for row in times_rows:
        for col_idx in range(2, 2 + trip_count):
            val = row[col_idx].strip() if col_idx < len(row) else ""
            if val != "":
                stop_time_count += 1

    agency_name = agency_rows[0][1].strip() if agency_rows and len(agency_rows[0]) > 1 else ""
    agency_tz = agency_rows[0][3].strip() if agency_rows and len(agency_rows[0]) > 3 else ""
    route_short_name = route_rows[0][1].strip() if route_rows and len(route_rows[0]) > 1 else ""
    route_id = route_rows[0][0].strip() if route_rows and len(route_rows[0]) > 0 else ""
    service_dates = [r[1].strip() for r in date_rows if len(r) > 1 and r[1].strip()]

    mapped_sheets = [s for s in EXPECTED_SHEETS if s in workbook]

    return {
        "sheetCount": len(workbook),
        "mappedSheetCount": len(mapped_sheets),
        "expectedSheetCount": len(EXPECTED_SHEETS),
        "agencyCount": len(agency_rows),
        "agencyName": agency_name,
        "agencyTimezone": agency_tz,
        "stopCount": len(stop_rows),
        "routeCount": len(route_rows),
        "routeId": route_id,
        "routeShortName": route_short_name,
        "serviceDateCount": len(service_dates),
        "serviceDates": service_dates,
        "tripCount": trip_count,
        "tripNames": trip_headers,
        "timesRowCount": len(times_rows),
        "stopTimeCount": stop_time_count,
        "zipFilename": compute_zip_filename(workbook),
    }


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
        self.send_response(int(status))
        self._send_common_headers(no_store=True)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        if close_connection:
            self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)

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
        else:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown API endpoint."})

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

        try:
            issues = engine.validate(workbook)
        except Exception as exc:
            self._send_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"error": f"Validation error: {exc}"},
            )
            return

        gtfs_preview = None
        if not issues:
            try:
                zip_bytes = engine.build_zip(workbook)
                gtfs_preview = inspect_gtfs_zip(zip_bytes)
            except ValueError:
                gtfs_preview = None

        self._send_json(
            HTTPStatus.OK,
            {
                "filename": filename,
                "workbook": workbook,
                "sheetOrder": list(workbook.keys()),
                "issues": issues,
                "valid": len(issues) == 0,
                "summary": summarize_workbook(workbook),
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
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body."})
            return

        sample_name = payload.get("sample", "Demo.xlsx") if isinstance(payload, dict) else ""
        if sample_name not in SAMPLE_WHITELIST:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Sample must be Demo.xlsx or Example.xlsx."},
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
        body = self._read_bounded_body(self.server.max_json_bytes)
        if body is None:
            return
        try:
            payload = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body."})
            return

        if not isinstance(payload, dict) or "workbook" not in payload:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Request body must be a JSON object with a 'workbook' field."},
            )
            return

        try:
            workbook = normalize_workbook_payload(payload["workbook"])
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        try:
            engine = self.server.get_engine()
        except RuntimeError as exc:
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
            return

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
        if not issues:
            try:
                zip_bytes = engine.build_zip(workbook)
                gtfs_preview = inspect_gtfs_zip(zip_bytes)
            except ValueError as exc:
                self._send_json(
                    HTTPStatus.UNPROCESSABLE_ENTITY,
                    {
                        "error": str(exc),
                        "issues": issues,
                        "valid": False,
                        "summary": summarize_workbook(workbook),
                    },
                )
                return

        self._send_json(
            HTTPStatus.OK,
            {
                "issues": issues,
                "valid": len(issues) == 0,
                "summary": summarize_workbook(workbook),
                "gtfsPreview": gtfs_preview,
            },
        )

    def _handle_export(self) -> None:
        body = self._read_bounded_body(self.server.max_json_bytes)
        if body is None:
            return
        try:
            payload = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON body."})
            return

        if not isinstance(payload, dict) or "workbook" not in payload:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Request body must be a JSON object with a 'workbook' field."},
            )
            return

        try:
            workbook = normalize_workbook_payload(payload["workbook"])
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        try:
            engine = self.server.get_engine()
        except RuntimeError as exc:
            self._send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": str(exc)})
            return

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

        zip_name = compute_zip_filename(workbook)
        self._send_bytes(
            HTTPStatus.OK,
            zip_bytes,
            "application/zip",
            disposition=f'attachment; filename="{zip_name}"',
            no_store=True,
            extra_headers={"X-GTFS-Filename": zip_name},
        )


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
    print("Local mode only (127.0.0.1). Uploaded workbooks stay in memory. Press Ctrl+C to stop.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping TransitLens GTFS Builder...", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
