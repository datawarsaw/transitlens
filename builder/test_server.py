"""Integration and functional tests for TransitLens GTFS Builder server.

Run with either:
  python -m unittest builder/test_server.py -v
  .venv/Scripts/python.exe -m pytest builder/test_server.py -v
"""

from __future__ import annotations

import copy
import http.client
import io
import json
import sys
import threading
import unittest
import zipfile
from pathlib import Path
from typing import Any

BUILDER_DIR = Path(__file__).resolve().parent
if str(BUILDER_DIR) not in sys.path:
    sys.path.insert(0, str(BUILDER_DIR))

import server as builder_server  # noqa: E402

try:
    import openpyxl  # type: ignore[import-untyped]
    import engine as real_engine  # type: ignore[import-not-found]

    HAS_REAL_ENGINE = True
except ImportError:
    openpyxl = None
    real_engine = None
    HAS_REAL_ENGINE = False


def _make_stub_engine() -> Any:
    """Minimal contract-compliant engine stub for isolated security/API tests."""
    class StubEngine:
        @staticmethod
        def parse_xlsx(data: bytes) -> dict[str, list[list[str]]]:
            if data == b"BAD":
                raise ValueError("Invalid workbook structure")
            return {
                "Agency": [
                    ["agency_id", "agency_name", "agency_url", "agency_timezone"],
                    ["A1", "Warsaw Transit", "https://example.org", "Europe/Warsaw"],
                ],
                "Stops": [
                    ["stop_id", "stop_name", "stop_lat", "stop_lon"],
                    ["001", "West", "52.2297", "21.0122"],
                    ["002", "Central", "52.2319", "21.0067"],
                    ["003", "Museum", "52.2350", "21.0200"],
                ],
                "Routes": [
                    ["route_id", "route_short_name", "route_type"],
                    ["R07", "07", "3"],
                ],
                "Service dates": [
                    ["service_id", "date"],
                    ["S1", "20270108"],
                ],
                "Times": [
                    ["Stop ID", "Stop", "Trip 01", "Trip 02"],
                    ["001", "West", "08:00", "08:30"],
                    ["002", "Central", "08:12", "08:27"],
                    ["999", "Museum", "08:24", "08:54"],
                ],
            }

        @staticmethod
        def validate(book: dict[str, list[list[str]]]) -> list[dict[str, Any]]:
            issues: list[dict[str, Any]] = []
            times = book.get("Times", [])
            if len(times) > 2 and len(times[2]) > 3 and times[2][3] == "08:27":
                issues.append(
                    {
                        "sheet": "Times",
                        "cell": "D3",
                        "code": "chronology",
                        "message": "Central at 08:27 comes before West at 08:30 on Trip 02.",
                        "suggestion": "08:42",
                    }
                )
            stop_ids = {r[0] for r in book.get("Stops", [])[1:] if r}
            if len(times) > 3 and times[3][0] not in stop_ids:
                issues.append(
                    {
                        "sheet": "Times",
                        "cell": "A4",
                        "code": "unknown_stop",
                        "message": f"Museum refers to {times[3][0]}, which is missing from Stops.",
                        "suggestion": "003",
                    }
                )
            return issues

        @staticmethod
        def build_zip(book: dict[str, list[list[str]]]) -> bytes:
            if StubEngine.validate(book):
                raise ValueError("Cannot build ZIP with validation errors")
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("agency.txt", "agency_id,agency_name,agency_url,agency_timezone\nA1,Warsaw Transit,https://example.org,Europe/Warsaw\n")
                zf.writestr("stops.txt", "stop_id,stop_name,stop_lat,stop_lon\n001,West,52.2297,21.0122\n002,Central,52.2319,21.0067\n003,Museum,52.2350,21.0200\n")
                zf.writestr("routes.txt", "route_id,route_short_name,route_type\nR07,07,3\n")
                zf.writestr("trips.txt", "route_id,service_id,trip_id\nR07,S1,trip_01\nR07,S1,trip_02\n")
                zf.writestr("stop_times.txt", "trip_id,arrival_time,departure_time,stop_id,stop_sequence\ntrip_01,08:00:00,08:00:00,001,1\n")
                zf.writestr("calendar_dates.txt", "service_id,date,exception_type\nS1,20270108,1\n")
            return buf.getvalue()

    return StubEngine


def _build_in_memory_demo_xlsx(*, with_errors: bool = True, overnight: bool = False) -> bytes:
    """Create an in-memory .xlsx workbook conforming to the shared contract."""
    assert openpyxl is not None
    wb = openpyxl.Workbook()
    ws_agency = wb.active
    ws_agency.title = "Agency"
    ws_agency.append(["agency_id", "agency_name", "agency_url", "agency_timezone"])
    ws_agency.append(["01", "Warsaw Data Studio", "https://transitlens.example", "Europe/Warsaw"])

    ws_stops = wb.create_sheet("Stops")
    ws_stops.append(["stop_id", "stop_name", "stop_lat", "stop_lon"])
    ws_stops.append(["001", "West", "52.2297", "21.0122"])
    ws_stops.append(["002", "Central", "52.2319", "21.0067"])
    ws_stops.append(["003", "Museum", "52.2350", "21.0200"])

    ws_routes = wb.create_sheet("Routes")
    ws_routes.append(["route_id", "route_short_name", "route_type"])
    ws_routes.append(["07", "07", "3"])

    ws_dates = wb.create_sheet("Service dates")
    ws_dates.append(["service_id", "date"])
    ws_dates.append(["SVC01", "20270108"])
    ws_dates.append(["SVC01", "20270109"])

    ws_times = wb.create_sheet("Times")
    ws_times.append(["Stop ID", "Stop", "Trip 01", "Trip 02"])
    t2_1 = "23:55" if overnight else "08:30"
    t2_2 = "24:10" if overnight else ("08:27" if with_errors else "08:42")
    t2_3 = "24:25" if overnight else "08:54"
    stop3 = "999" if with_errors else "003"
    ws_times.append(["001", "West", "08:00", t2_1])
    ws_times.append(["002", "Central", "08:12", t2_2])
    ws_times.append([stop3, "Museum", "08:24", t2_3])

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _request(
    port: int,
    method: str,
    path: str,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    req_headers = {"Host": f"127.0.0.1:{port}"}
    if headers:
        req_headers.update(headers)
    if body is not None and "Content-Length" not in req_headers:
        req_headers["Content-Length"] = str(len(body))
    try:
        conn.request(method, path, body=body, headers=req_headers)
        resp = conn.getresponse()
        data = resp.read()
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        return resp.status, resp_headers, data
    finally:
        conn.close()


class ServerSecurityAndContractTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = builder_server.BuilderHTTPServer(
            ("127.0.0.1", 0),
            builder_server.BuilderRequestHandler,
            base_dir=BUILDER_DIR,
            engine_module=_make_stub_engine(),
            max_upload_bytes=1024,
            max_json_bytes=4096,
        )
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.srv.server_port

    def tearDown(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()

    def test_whitelist_serves_ui_and_blocks_source_files(self) -> None:
        for ok_path, expected_ct in [
            ("/", "text/html"),
            ("/index.html", "text/html"),
            ("/styles.css", "text/css"),
            ("/app.js", "application/javascript"),
        ]:
            status, headers, body = _request(self.port, "GET", ok_path)
            self.assertEqual(status, 200)
            self.assertIn(expected_ct, headers["content-type"])
            self.assertGreater(len(body), 0)
            self.assertIn("default-src 'self'", headers["content-security-policy"])
            self.assertEqual(headers["x-content-type-options"], "nosniff")
            self.assertEqual(headers["x-frame-options"], "DENY")

        for blocked in [
            "/server.py",
            "/engine.py",
            "/test_server.py",
            "/requirements.txt",
            "/run.cmd",
            "/../pyproject.toml",
            "/%2e%2e/README.md",
            "/README.md",
        ]:
            status, _, _ = _request(self.port, "GET", blocked)
            self.assertEqual(status, 404, f"Expected 404 for {blocked}")

    def test_cross_origin_and_bad_host_rejected(self) -> None:
        status, _, body = _request(
            self.port,
            "POST",
            "/api/validate",
            body=b"{}",
            headers={"Origin": "https://evil.example", "Content-Type": "application/json"},
        )
        self.assertEqual(status, 403)
        self.assertIn(b"cross-origin", body.lower())

        status, _, _ = _request(
            self.port,
            "POST",
            "/api/validate",
            body=b"{}",
            headers={"Sec-Fetch-Site": "cross-site", "Content-Type": "application/json"},
        )
        self.assertEqual(status, 403)

        status, headers, _ = _request(
            self.port,
            "OPTIONS",
            "/api/parse",
            headers={"Origin": "https://evil.example"},
        )
        self.assertEqual(status, 403)
        self.assertNotIn("access-control-allow-origin", headers)

        status, _, _ = _request(
            self.port,
            "GET",
            "/api/health",
            headers={"Host": "evil.local:8765"},
        )
        self.assertEqual(status, 403)

    def test_size_limits_enforced(self) -> None:
        too_large = b"X" * 2048  # max_upload_bytes=1024 on test fixture
        status, _, body = _request(
            self.port,
            "POST",
            "/api/parse",
            body=too_large,
            headers={"Content-Type": "application/octet-stream", "X-Filename": "big.xlsx"},
        )
        self.assertEqual(status, 413)
        self.assertIn(b"limit", body.lower())

    def test_stub_parse_edit_validate_export_flow(self) -> None:
        status, _, data = _request(self.port, "POST", "/api/parse", body=b"BAD")
        self.assertEqual(status, 400)
        self.assertIn("Invalid workbook structure", json.loads(data)["error"])

        status, _, data = _request(
            self.port,
            "POST",
            "/api/parse",
            body=b"PK-mock-xlsx",
            headers={"X-Filename": "Demo.xlsx"},
        )
        self.assertEqual(status, 200)
        parsed = json.loads(data)
        self.assertFalse(parsed["valid"])
        self.assertEqual(len(parsed["issues"]), 2)
        self.assertIsNone(parsed["gtfsPreview"])

        status, _, err_data = _request(
            self.port,
            "POST",
            "/api/export",
            body=json.dumps({"workbook": parsed["workbook"]}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 422)
        self.assertIn("blocked", json.loads(err_data)["error"].lower())

        fixed = copy.deepcopy(parsed["workbook"])
        fixed["Times"][2][3] = "08:42"
        fixed["Times"][3][0] = "003"
        status, _, val_data = _request(
            self.port,
            "POST",
            "/api/validate",
            body=json.dumps({"workbook": fixed}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        val_json = json.loads(val_data)
        self.assertTrue(val_json["valid"])
        self.assertEqual(val_json["issues"], [])
        self.assertEqual(val_json["gtfsPreview"]["fileCount"], 6)

        status, headers, zip_bytes = _request(
            self.port,
            "POST",
            "/api/export",
            body=json.dumps({"workbook": fixed}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["content-type"], "application/zip")
        self.assertEqual(headers["x-gtfs-filename"], "transitlens-07.zip")
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            self.assertEqual(
                set(zf.namelist()),
                {
                    "agency.txt",
                    "stops.txt",
                    "routes.txt",
                    "trips.txt",
                    "stop_times.txt",
                    "calendar_dates.txt",
                },
            )


@unittest.skipUnless(HAS_REAL_ENGINE, "openpyxl + builder/engine.py required")
class RealEngineIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.srv = builder_server.bind_local_server(0, base_dir=BUILDER_DIR)
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.srv.server_port

    def tearDown(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()

    def test_invalid_unicode(self):
        for raw in (b'\xff', b'{"workbook":{"Agency":[["\\ud800"]]}}', b'{"workbook":{"\\udfff":[]}}'):
            status, _, reply = _request(self.port, "POST", "/api/validate", raw)
            self.assertEqual(status, 400)
            self.assertLess(len(reply), 256)

    def test_direct_request_limits(self):
        for url, limit in (("/api/parse", 8), ("/api/validate", 10)):
            status, _, reply = _request(self.port, "POST", url, b"x" * (limit * 1024**2 + 1))
            self.assertEqual(status, 413)
            self.assertLess(len(reply), 256)

    def test_real_engine_upload_any_sheet_edit_and_overnight_zip(self) -> None:
        raw_xlsx = _build_in_memory_demo_xlsx(with_errors=True)
        status, _, body = _request(
            self.port,
            "POST",
            "/api/parse",
            body=raw_xlsx,
            headers={
                "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                "X-Filename": "SyntheticDemo.xlsx",
            },
        )
        self.assertEqual(status, 200)
        parsed = json.loads(body)
        self.assertFalse(parsed["valid"])
        self.assertEqual(len(parsed["issues"]), 2)
        issue_map = {(i["sheet"], i["cell"]): i for i in parsed["issues"]}
        self.assertEqual(issue_map[("Times", "D3")]["suggestion"], "08:42")
        self.assertEqual(issue_map[("Times", "A4")]["suggestion"], "003")

        # Export must be blocked
        status, _, _ = _request(
            self.port,
            "POST",
            "/api/export",
            body=json.dumps({"workbook": parsed["workbook"]}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 422)

        # Introduce an error on a non-Times sheet (Stops!C2 invalid lat), verify revalidation catches it
        edited = copy.deepcopy(parsed["workbook"])
        edited["Times"][2][3] = "08:42"
        edited["Times"][3][0] = "003"
        edited["Stops"][1][2] = "999"
        status, _, vbody = _request(
            self.port,
            "POST",
            "/api/validate",
            body=json.dumps({"workbook": edited}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        vjson = json.loads(vbody)
        self.assertFalse(vjson["valid"])
        self.assertTrue(any(i["sheet"] == "Stops" and i["cell"] == "C2" for i in vjson["issues"]))

        # Fix Stops!C2 and also test >24:00 overnight times on Trip 02
        edited["Stops"][1][2] = "52.2297"
        edited["Times"][1][3] = "23:55"
        edited["Times"][2][3] = "24:10"
        edited["Times"][3][3] = "24:25"
        status, _, vbody2 = _request(
            self.port,
            "POST",
            "/api/validate",
            body=json.dumps({"workbook": edited}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        vjson2 = json.loads(vbody2)
        self.assertTrue(vjson2["valid"], f"Unexpected issues: {vjson2['issues']}")
        self.assertEqual(vjson2["gtfsPreview"]["fileCount"], 6)

        # Build & inspect real ZIP
        status, headers, zip_bytes = _request(
            self.port,
            "POST",
            "/api/export",
            body=json.dumps({"workbook": edited}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["content-type"], "application/zip")
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            self.assertEqual(
                set(zf.namelist()),
                {
                    "agency.txt",
                    "stops.txt",
                    "routes.txt",
                    "trips.txt",
                    "stop_times.txt",
                    "calendar_dates.txt",
                },
            )
            stop_times = zf.read("stop_times.txt").decode("utf-8")
            self.assertIn("24:10:00", stop_times)
            self.assertIn("24:25:00", stop_times)
            self.assertIn(",003,", stop_times)
            cal = zf.read("calendar_dates.txt").decode("utf-8")
            self.assertIn("20270108", cal)
            self.assertIn("20270109", cal)
            routes = zf.read("routes.txt").decode("utf-8")
            self.assertIn("07,01,07,3", routes)

    @unittest.skipUnless(
        (BUILDER_DIR / "Demo.xlsx").is_file() and (BUILDER_DIR / "Example.xlsx").is_file(),
        "Sample Demo.xlsx and Example.xlsx not yet present",
    )
    def test_real_sample_files_end_to_end(self) -> None:
        for sample_name in ("Demo.xlsx", "Example.xlsx"):
            status, headers, raw = _request(self.port, "GET", f"/{sample_name}")
            self.assertEqual(status, 200)
            self.assertIn("spreadsheetml", headers["content-type"])
            self.assertEqual(raw[:2], b"PK")

        status, _, body = _request(
            self.port,
            "POST",
            "/api/load-sample",
            body=json.dumps({"sample": "Demo.xlsx"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        demo = json.loads(body)
        self.assertFalse(demo["valid"])
        self.assertEqual(len(demo["issues"]), 2)

        fixed = copy.deepcopy(demo["workbook"])
        fixed["Times"][2][3] = "08:42"
        fixed["Times"][3][0] = "003"
        status, _, zip_bytes = _request(
            self.port,
            "POST",
            "/api/export",
            body=json.dumps({"workbook": fixed}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            self.assertEqual(len(zf.namelist()), 6)
            self.assertIn("08:42:00", zf.read("stop_times.txt").decode("utf-8"))

        status, _, ex_body = _request(
            self.port,
            "POST",
            "/api/load-sample",
            body=json.dumps({"sample": "Example.xlsx"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        ex = json.loads(ex_body)
        self.assertTrue(ex["valid"], f"Example.xlsx had unexpected issues: {ex['issues']}")
        status, _, ex_zip = _request(
            self.port,
            "POST",
            "/api/export",
            body=json.dumps({"workbook": ex["workbook"]}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 200)
        with zipfile.ZipFile(io.BytesIO(ex_zip), "r") as zf:
            self.assertEqual(len(zf.namelist()), 6)


if __name__ == "__main__":
    unittest.main()
