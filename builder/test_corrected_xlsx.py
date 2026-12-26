"""Corrected .xlsx download, ZIP naming, upfront limits and warning passthrough."""

from __future__ import annotations

import copy
import io
import json
import socket
import sys
import threading
import time
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

BUILDER_DIR = Path(__file__).resolve().parent
if str(BUILDER_DIR) not in sys.path:
    sys.path.insert(0, str(BUILDER_DIR))

try:
    import openpyxl
except ImportError as exc:
    raise unittest.SkipTest("openpyxl is required") from exc

import engine  # noqa: E402
import server as builder_server  # noqa: E402
from test_server import _request  # noqa: E402


def demo_fixed() -> dict[str, list[list[str]]]:
    book = engine.parse_xlsx((BUILDER_DIR / "Demo.xlsx").read_bytes())
    book["Times"][2][3] = "08:42"
    book["Times"][3][0] = "003"
    return book


def example() -> dict[str, list[list[str]]]:
    return engine.parse_xlsx((BUILDER_DIR / "Example.xlsx").read_bytes())


class ApiCase(unittest.TestCase):
    engine_module = None

    def setUp(self) -> None:
        self.srv = builder_server.bind_local_server(0, engine_module=self.engine_module)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.port = self.srv.server_port

    def tearDown(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()

    def post(self, path: str, payload: object) -> tuple[int, dict[str, str], bytes]:
        return _request(
            self.port, "POST", path,
            body=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )

    def post_json(self, path: str, payload: object) -> tuple[int, dict]:
        status, _, body = self.post(path, payload)
        return status, json.loads(body)


class CorrectedXlsxTests(ApiCase):
    def export(self, book, filename="Demo.xlsx") -> bytes:
        status, headers, data = self.post("/api/export-xlsx", {"workbook": book, "filename": filename})
        self.assertEqual(status, 200, data[:300])
        self.assertEqual(headers["content-type"], builder_server.XLSX_CONTENT_TYPE)
        self.assertEqual(headers["cache-control"], "no-store")
        return data

    def test_reimport_gives_byte_identical_zip_with_the_same_name(self) -> None:
        for book, name in ((demo_fixed(), "Demo.xlsx"), (example(), "Example.xlsx")):
            with self.subTest(name):
                status, headers, xlsx = self.post("/api/export-xlsx", {"workbook": book, "filename": name})
                self.assertEqual(status, 200)
                corrected_name = headers["x-workbook-filename"]
                self.assertRegex(corrected_name, rf"^{name[:-5].lower()}-corrected-[0-9a-f]{{8}}\.xlsx$")
                self.assertIn(corrected_name, headers["content-disposition"])

                status, _, body = _request(
                    self.port, "POST", "/api/parse", body=xlsx, headers={"X-Filename": corrected_name}
                )
                parsed = json.loads(body)
                self.assertEqual((status, parsed["valid"], parsed["workbook"]), (200, True, book))
                _, before, zip_before = self.post("/api/export", {"workbook": book, "filename": name})
                _, after, zip_after = self.post(
                    "/api/export", {"workbook": parsed["workbook"], "filename": corrected_name}
                )
                self.assertEqual(zip_before, zip_after)
                self.assertEqual(before["x-gtfs-filename"], after["x-gtfs-filename"])
                self.assertEqual(before["x-gtfs-filename"], parsed["summary"]["zipFilename"])

    def test_ids_and_times_are_text_cells(self) -> None:
        sheets = openpyxl.load_workbook(io.BytesIO(self.export(example(), "Example.xlsx")))
        self.assertEqual(sheets.sheetnames, list(builder_server.EXPECTED_SHEETS))
        for sheet in sheets:
            for row in sheet.iter_rows():
                for cell in row:
                    self.assertEqual((cell.data_type, cell.number_format), ("s", "@"), cell.coordinate)
        self.assertEqual(sheets["Stops"]["A2"].value, "001")
        self.assertEqual(sheets["Routes"]["A2"].value, "07")
        self.assertEqual(sheets["Times"]["E5"].value, "24:18")
        self.assertEqual(sheets["Service dates"]["B2"].value, "20270108")

    def test_hostile_text_stays_literal(self) -> None:
        values = [
            '=HYPERLINK("http://evil.example","x")', "+1+1", "-1", "@SUM(A1)", "#N/A", "#REF!",
            "TRUE", "1e5", " padded ", "Łódź <&> \"q\"", "'quoted",
        ]
        for value in values:
            with self.subTest(value):
                book = demo_fixed()
                book["Agency"][1][1] = value
                data = self.export(book)
                self.assertEqual(engine.parse_xlsx(data), book)
                self.assertEqual(engine.build_zip(engine.parse_xlsx(data)), engine.build_zip(book))
                with zipfile.ZipFile(io.BytesIO(data)) as archive:
                    for name in archive.namelist():
                        if name.startswith("xl/worksheets/"):
                            self.assertNotRegex(archive.read(name).decode("utf-8"), r"<f[ >]|t=\"e\"")

    def test_workbook_data_never_reaches_disk(self) -> None:
        with patch("tempfile.mkstemp", side_effect=AssertionError("temporary file")), patch(
            "tempfile.NamedTemporaryFile", side_effect=AssertionError("temporary file")
        ):
            self.assertEqual(builder_server.build_corrected_xlsx(example(), engine)[:2], b"PK")

    def test_work_in_progress_with_errors_can_be_saved(self) -> None:
        book = engine.parse_xlsx((BUILDER_DIR / "Demo.xlsx").read_bytes())
        book["Stops"][2][1] = ""
        reread = engine.parse_xlsx(self.export(book))
        self.assertEqual(reread, book)
        self.assertEqual(engine.validate(reread), engine.validate(book))

    def test_trailing_blank_cells_do_not_break_the_roundtrip(self) -> None:
        book = demo_fixed()
        book["Times"].append(["", "", "", ""])
        book["Stops"][1].append("")
        self.assertEqual(engine.parse_xlsx(self.export(book)), demo_fixed())

    def test_unstorable_text_and_wrong_sheets_are_refused(self) -> None:
        for value in ("bell\x07", "\ud800", "_x0041_", "a\rb"):
            book = demo_fixed()
            book["Agency"][1][1] = value
            status, body = self.post_json("/api/export-xlsx", {"workbook": book})
            self.assertEqual(status, 422, value)
            self.assertIn("not created", body["error"])
        book = demo_fixed()
        del book["Routes"]
        self.assertEqual(self.post("/api/export-xlsx", {"workbook": book})[0], 422)

    def test_endpoint_keeps_the_local_only_checks(self) -> None:
        for headers in ({"Origin": "https://evil.example"}, {"Sec-Fetch-Site": "cross-site"}, {"Host": "evil.local"}):
            status, _, _ = _request(self.port, "POST", "/api/export-xlsx", body=b"{}", headers=headers)
            self.assertEqual(status, 403)
        self.assertEqual(_request(self.port, "GET", "/api/export-xlsx")[0], 404)


class EarlyRejectionTests(ApiCase):
    """A rejected request must always get its reply, never a connection reset."""

    def test_repeated_rejected_requests_always_get_the_reply(self) -> None:
        evil = {"Origin": "https://evil.example"}
        cases = [
            ("POST", "/api/validate", b"{}", evil, 403),
            ("POST", "/api/parse", b"x" * 300_000, {"Host": "evil.local"}, 403),
            ("OPTIONS", "/api/parse", b"{}", evil, 403),
            ("POST", "/api/nope", b"{}", {}, 404),
            ("POST", "/api/load-sample", b"x" * 300_000, {}, 413),
        ]
        for method, path, body, headers, expected in cases:
            with self.subTest(method=method, path=path):
                for _ in range(200):
                    status, _, data = _request(self.port, method, path, body=body, headers=headers)
                    self.assertEqual(status, expected)
                    self.assertIn("error", json.loads(data))

    def test_file_just_over_the_upload_limit_gets_the_413_message(self) -> None:
        body = b"x" * (builder_server.MAX_UPLOAD_BYTES + 1)
        for _ in range(5):
            status, _, data = _request(self.port, "POST", "/api/parse", body=body)
            self.assertEqual(status, 413)
            self.assertIn(b"8 MB", data)

    def test_withheld_or_endless_body_cannot_hold_the_server(self) -> None:
        for length in (100, 10**12):
            with self.subTest(length), socket.create_connection(("127.0.0.1", self.port), timeout=5) as client:
                started = time.monotonic()
                client.sendall(
                    f"POST /api/validate HTTP/1.1\r\nHost: evil.local\r\nContent-Length: {length}\r\n\r\n{{".encode()
                )
                self.assertIn(b" 403 ", client.recv(4096))
                self.assertLess(time.monotonic() - started, builder_server.DISCARD_TIMEOUT_SECONDS + 1)


class ZipNameTests(ApiCase):
    def name(self, book, filename) -> str:
        status, headers, _ = self.post("/api/export", {"workbook": book, "filename": filename})
        self.assertEqual(status, 200)
        return headers["x-gtfs-filename"]

    def test_names_differ_by_workbook_and_content_and_are_stable(self) -> None:
        edited = copy.deepcopy(demo_fixed())
        edited["Times"][2][3] = "08:43"
        names = [
            self.name(demo_fixed(), "Demo.xlsx"),
            self.name(edited, "Demo.xlsx"),
            self.name(demo_fixed(), "Other.xlsx"),
            self.name(example(), "Example.xlsx"),
        ]
        self.assertEqual(len(set(names)), 4)
        self.assertRegex(names[0], r"^transitlens-demo-07-[0-9a-f]{8}\.zip$")
        self.assertEqual(names[0], self.name(demo_fixed(), "Demo.xlsx"))

    def test_hostile_source_names_give_safe_ascii_names(self) -> None:
        for raw in ('..\\..\\a"b\r\nX: y.xlsx', "Łódź/ rozkład.xlsx", "💥.xlsx", "x" * 500, 5, None):
            with self.subTest(raw):
                self.assertRegex(self.name(demo_fixed(), raw), r"^transitlens-[a-z0-9_-]{2,90}\.zip$")


class LimitsTests(ApiCase):
    def test_advertised_limits_match_the_engine(self) -> None:
        _, _, body = _request(self.port, "GET", "/api/health")
        health = json.loads(body)
        self.assertEqual(health["maxUploadBytes"], engine._MAX_UPLOAD)
        self.assertEqual(
            health["limits"],
            {
                "dataRows": engine._MAX_ROWS - 1,
                "trips": engine._MAX_COLUMNS - 2,
                "cells": engine._MAX_CELLS,
                "cellCharacters": engine._MAX_TEXT,
            },
        )

    def test_oversized_payloads_are_refused_before_the_engine_runs(self) -> None:
        cases = {
            "rows": [[]] * (builder_server.MAX_ROWS + 1),
            "columns": [[""] * (builder_server.MAX_COLUMNS + 1)],
            "cells": [[""] * 100] * (builder_server.MAX_CELLS // 100 + 1),
        }
        for path in ("/api/validate", "/api/export", "/api/export-xlsx"):
            for word, rows in cases.items():
                with self.subTest(path=path, limit=word):
                    status, body = self.post_json(path, {"workbook": {"Times": rows}})
                    self.assertEqual(status, 400)
                    self.assertIn(word, body["error"])

    def test_import_refuses_a_workbook_too_large_to_send_back(self) -> None:
        self.srv.max_json_bytes = 100
        status, body = self.post_json("/api/load-sample", {"sample": "Example.xlsx"})
        self.assertEqual(status, 413)
        self.assertIn("Split it", body["error"])


class WarningTests(ApiCase):
    warning = {"sheet": "Stops", "cell": "C2", "code": "far", "message": "Looks unusual."}

    def setUp(self) -> None:
        self.check = lambda book: [{**self.warning, "extra": "dropped"}]
        self.engine_module = SimpleNamespace(
            parse_xlsx=engine.parse_xlsx,
            validate=engine.validate,
            build_zip=engine.build_zip,
            plausibility_warnings=lambda book: self.check(book),
        )
        super().setUp()

    def test_warnings_are_returned_without_blocking(self) -> None:
        for path, payload in (
            ("/api/load-sample", {"sample": "Example.xlsx"}),
            ("/api/validate", {"workbook": example()}),
        ):
            status, body = self.post_json(path, payload)
            self.assertEqual((status, body["valid"], body["issues"]), (200, True, []))
            self.assertEqual(body["warnings"], [self.warning])
        self.assertEqual(self.post("/api/export", {"workbook": example()})[0], 200)

    def test_failing_or_missing_check_never_blocks(self) -> None:
        def fail(book):
            raise RuntimeError("boom")

        self.check = fail
        status, body = self.post_json("/api/validate", {"workbook": example()})
        self.assertEqual((status, body["valid"], body["warnings"]), (200, True, None))
        del self.engine_module.plausibility_warnings
        status, body = self.post_json("/api/validate", {"workbook": example()})
        self.assertEqual((status, body["valid"], body["warnings"]), (200, True, None))


class RealWarningTests(ApiCase):
    def test_engine_warning_reaches_the_api_and_export_still_works(self) -> None:
        book = demo_fixed()
        book["Stops"][1][2:4] = ["0", "0"]
        status, body = self.post_json("/api/validate", {"workbook": book})
        self.assertEqual((status, body["valid"]), (200, True))
        self.assertIn(("Stops", "C2"), {(w["sheet"], w["cell"]) for w in body["warnings"]})
        self.assertEqual(self.post("/api/export", {"workbook": book})[0], 200)


if __name__ == "__main__":
    unittest.main()
