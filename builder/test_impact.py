"""Tests for the optional comparison in builder/impact.py: safety, cleanup and real core counts."""

from __future__ import annotations

import base64
import copy
import http.client
import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from unittest import mock

BUILDER_DIR = Path(__file__).resolve().parent
if str(BUILDER_DIR) not in sys.path:
    sys.path.insert(0, str(BUILDER_DIR))

import impact  # noqa: E402

try:
    import duckdb  # noqa: F401
    import engine
    import pydantic  # noqa: F401
    import server as builder_server

    READY = True
except ImportError:
    READY = False

DAY = "2027-01-07"  # A Thursday: only service WKD runs in Network.xlsx.


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def edit_zip(data: bytes, changes: dict[str, str | None]) -> bytes:
    """Replace, add (new name) or remove (None) files of a GTFS ZIP."""
    with zipfile.ZipFile(io.BytesIO(data)) as source:
        files = {name: source.read(name).decode("utf-8") for name in source.namelist()}
    files.update(changes)
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        for name, text in files.items():
            if text is not None:
                archive.writestr(name, text)
    return out.getvalue()


def read_zip(data: bytes, name: str) -> str:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return archive.read(name).decode("utf-8")


class RequestTests(unittest.TestCase):
    """Input checks need neither the engine nor the optional packages."""

    good = {"date": DAY, "baselineName": "Old.ZIP", "baselineBase64": b64(b"data")}

    def test_accepts_zip_and_xlsx_names(self) -> None:
        self.assertEqual(impact.parse_request(self.good), (DAY, ".zip", b"data"))
        self.assertEqual(impact.parse_request({**self.good, "baselineName": "a.b.xlsx"})[1], ".xlsx")

    def test_rejects_bad_fields(self) -> None:
        cases = {
            "date": [None, 5, "", "20270107", "2027-02-30", "2027-1-7", "0001-01-01", "2027-01-07\n", "2027-W01-4"],
            "baselineName": [None, 5, "", "feed", "feed.csv", "feed.zip.exe", "zip", "xlsx"],
            "baselineBase64": [None, 5, "", "%%%", "YWJj\n", "data:application/zip;base64,YWJj", "é", "YQ"],
        }
        for field, values in cases.items():
            for value in values:
                with self.subTest(field=field, value=value), self.assertRaises(impact.ImpactError) as caught:
                    impact.parse_request({**self.good, field: value})
                self.assertEqual(caught.exception.status, 400)

    def test_size_limit(self) -> None:
        exact = b64(bytes(impact.MAX_BASELINE_BYTES))
        self.assertEqual(len(impact.parse_request({**self.good, "baselineBase64": exact})[2]), 8 * 1024 * 1024)
        for extra in (1, 3):
            with self.assertRaises(impact.ImpactError) as caught:
                impact.parse_request({**self.good, "baselineBase64": b64(bytes(impact.MAX_BASELINE_BYTES + extra))})
            self.assertEqual(caught.exception.status, 413)


@unittest.skipUnless(READY, "openpyxl, tzdata, duckdb and pydantic required")
class CompareTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.xlsx = (BUILDER_DIR / "Network.xlsx").read_bytes()
        cls.book = engine.parse_xlsx(cls.xlsx)
        cls.zip = engine.build_zip(cls.book)

    def setUp(self) -> None:
        # Every temporary file of the comparison must be created, and removed, in here.
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.temp = Path(folder.name)
        patcher = mock.patch.object(tempfile, "tempdir", str(self.temp))
        patcher.start()
        self.addCleanup(patcher.stop)

    def tearDown(self) -> None:
        self.assertEqual(list(self.temp.iterdir()), [], "temporary files were left behind")

    def fails(self, baseline: bytes, status: int = 422) -> str:
        with self.assertRaises(impact.ImpactError) as caught:
            impact.compare(baseline, self.zip, DAY)
        self.assertEqual(caught.exception.status, status)
        message = str(caught.exception)
        self.assertNotIn(str(self.temp), message)
        self.assertNotIn("transitlens-impact-", message)
        return message

    def test_changes_are_signed_and_unchanged_ids_are_left_out(self) -> None:
        book = copy.deepcopy(self.book)
        for row in book["Trips"]:
            if row[0] == "Trip 01":
                row[2] = "SAT"
        reply = impact.compare(self.zip, engine.build_zip(book), DAY)
        self.assertLess(reply["delta"]["trips"], 0)
        for total in reply["delta"]:
            self.assertEqual(reply["delta"][total], reply["after"][total] - reply["before"][total])
        for changes in (reply["routes"], reply["stops"]):
            self.assertTrue(changes)
            self.assertEqual(sum(c["delta"] for c in changes), reply["delta"]["departures"])
            self.assertTrue(all(c["delta"] == c["after"] - c["before"] != 0 for c in changes))
        self.assertEqual([c["id"] for c in reply["routes"]], ["R07"])

    def test_day_without_service_is_zero(self) -> None:
        reply = impact.compare(self.zip, self.zip, "1999-01-01")
        zero = {"trips": 0, "departures": 0, "stops": 0, "routes": 0}
        self.assertEqual(reply, {"date": "1999-01-01", "before": zero, "after": zero, "delta": zero,
                                 "routes": [], "stops": []})

    def test_unusual_text_does_not_change_counts(self) -> None:
        reference = impact.compare(self.zip, self.zip, DAY)["after"]
        texts = ('a;b;c', 'say "hi", twice', "it's; 'x", "tab-free | pipe", "Łódź 東京 🚌", "=1+1", "#x", "\\", '"', "\\\"")
        for text in texts:
            with self.subTest(text=text):
                book = copy.deepcopy(self.book)
                book["Agency"][1][1] = text
                for row in book["Stops"][1:]:
                    row[1] = text
                for row in book["Times"][1:]:
                    row[1] = text
                for row in book["Routes"][1:]:
                    row[1] = text
                old_id = book["Stops"][1][0]
                for sheet in ("Stops", "Times"):
                    for row in book[sheet][1:]:
                        if row[0] == old_id:
                            row[0] = text
                self.assertEqual(engine.validate(book), [])
                reply = impact.compare(self.zip, engine.build_zip(book), DAY)
                self.assertEqual(reply["after"], reference)
                self.assertEqual({c["id"] for c in reply["stops"]}, {old_id, text})

    def test_quoted_text_before_ids_does_not_shift_columns(self) -> None:
        lines = read_zip(self.zip, "trips.txt").splitlines()
        text = "trip_headsign," + lines[0] + "\r\n" + "".join(
            f'"Via ""Old"", then\nnew town",{line}\r\n' for line in lines[1:])
        feed = edit_zip(self.zip, {"trips.txt": "\ufeff" + text})
        self.assertEqual(impact.compare(feed, self.zip, DAY), impact.compare(self.zip, self.zip, DAY))

    def test_smallest_workbook(self) -> None:
        feed = engine.build_zip(engine.parse_xlsx((BUILDER_DIR / "Example.xlsx").read_bytes()))
        day = read_zip(feed, "calendar_dates.txt").splitlines()[1].split(",")[1]
        reply = impact.compare(feed, feed, f"{day[:4]}-{day[4:6]}-{day[6:]}")
        self.assertEqual(reply["after"]["departures"], len(read_zip(feed, "stop_times.txt").splitlines()) - 1)

    def test_unusable_baselines(self) -> None:
        trips, times = read_zip(self.zip, "trips.txt"), read_zip(self.zip, "stop_times.txt")
        dates = "service_id,date,exception_type\n"
        cases = {
            "not a ZIP": (b"PK not a zip", "corrupted"),
            "truncated": (self.zip[:-40], "corrupted"),
            "missing file": (edit_zip(self.zip, {"stops.txt": None}), "stops.txt"),
            "missing column": (edit_zip(self.zip, {"trips.txt": "trip_id\n1\n"}), "route_id"),
            "empty file": (edit_zip(self.zip, {"trips.txt": ""}), "trips.txt"),
            "traversal": (edit_zip(self.zip, {"../evil.txt": "x"}), "traversal"),
            "same file twice": (edit_zip(self.zip, {"old/trips.txt": trips}), "more than once"),
            "duplicate trip": (edit_zip(self.zip, {"trips.txt": trips + trips.splitlines()[1] + "\n"}), "repeated trip_id"),
            "unknown route": (edit_zip(self.zip, {"trips.txt": trips + "nope,WKD,new\n"}), "route_id"),
            "unknown service": (edit_zip(self.zip, {"trips.txt": trips + "R07,nope,new\n"}), "service_id"),
            "empty service": (edit_zip(self.zip, {"trips.txt": trips + "R07,,new\n"}), "service_id"),
            "unknown trip": (edit_zip(self.zip, {"stop_times.txt": times + "nope,08:00:00,08:00:00,001,1\n"}), "trip_id"),
            "unknown stop": (edit_zip(self.zip, {"stop_times.txt": times + "trip_01,23:00:00,23:00:00,nope,99\n"}), "stop_id"),
            "repeated sequence": (edit_zip(self.zip, {"stop_times.txt": times + times.splitlines()[1] + "\n"}), "stop_sequence"),
            "wrong encoding": (edit_zip(self.zip, {}).replace(b"Alpha", b"Alph\xff"), "damaged"),
            "malformed quotes": (
                edit_zip(self.zip, {"trips.txt": "trip_headsign," + trips.replace("\nR", '\n"Old" town,R')}), "quotation"),
            "stray quote": (
                edit_zip(self.zip, {"trips.txt": "trip_headsign," + trips.replace("\nR", '\n5" pipe,R')}), "quotation"),
            "uneven row": (edit_zip(self.zip, {"trips.txt": trips + "R07,WKD,new,extra\n"}), "columns"),
            "bad date": (edit_zip(self.zip, {"calendar_dates.txt": dates + "WKD,2027-01-07,1\n"}), "calendar_dates"),
            "frequencies": (
                edit_zip(self.zip, {"frequencies.txt": "trip_id,start_time,end_time,headway_secs\n"
                                    + "trip_01,00:00:00,99:00:00,1\n" * 10}),
                "too many departures",
            ),
            "compression bomb": (self._bomb(), "compression"),
            "damaged member": (self._damaged(), "damaged"),
        }
        for name, (data, expected) in cases.items():
            with self.subTest(name):
                self.assertIn(expected, self.fails(data))

    def _bomb(self) -> bytes:
        out = io.BytesIO(self.zip)
        with zipfile.ZipFile(out, "a", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("shapes.txt", bytes(50_000_000))
        return out.getvalue()

    def _damaged(self) -> bytes:
        at = self.zip.index(b"trip_01")
        return self.zip[:at] + b"TRIP_01" + self.zip[at + 7:]  # The CRC no longer matches.

    def test_ordinary_frequencies_are_counted(self) -> None:
        before = impact.compare(self.zip, self.zip, DAY)["before"]
        feed = edit_zip(self.zip, {"frequencies.txt": "trip_id,start_time,end_time,headway_secs\n"
                                   "trip_01,08:00:00,09:00:00,600\n"})
        # Six departures (08:00 to 08:50) replace the one in stop_times.txt.
        stops = read_zip(self.zip, "stop_times.txt").count("\ntrip_01,")
        after = impact.compare(feed, self.zip, DAY)["before"]
        self.assertEqual(after["trips"], before["trips"] + 5)
        self.assertEqual(after["departures"], before["departures"] + 5 * stops)

    def test_known_but_inactive_services_are_zero(self) -> None:
        dates_only = "service_id,date,exception_type\nWKD,20270201,1\nSAT,20270201,1\n"
        removed = "service_id,date,exception_type\nWKD,20270107,2\n"
        for name, feed in (
            ("listed only in calendar_dates.txt",
             edit_zip(self.zip, {"calendar.txt": None, "calendar_dates.txt": dates_only})),
            ("removed on this date", edit_zip(self.zip, {"calendar_dates.txt": removed})),
        ):
            with self.subTest(name):
                self.assertEqual(impact.compare(feed, self.zip, DAY)["before"]["trips"], 0)

    def test_timeout_stops_the_child_and_removes_files(self) -> None:
        with self.assertRaises(impact.ImpactError) as caught:
            impact.compare(self.zip, self.zip, DAY, timeout=0.2)
        self.assertEqual(caught.exception.status, 504)

    def test_waits_for_a_running_comparison(self) -> None:
        with impact._one_at_a_time, self.assertRaises(impact.ImpactError) as caught:
            impact.compare(self.zip, self.zip, DAY, timeout=0.1)
        self.assertEqual(caught.exception.status, 503)

    def test_unexpected_child_failure_is_generic(self) -> None:
        with mock.patch.object(subprocess, "run", return_value=mock.Mock(stdout=b"", stderr=b"secret path")):
            with mock.patch("sys.stderr", io.StringIO()):
                self.assertEqual(self.fails(self.zip, 500), "The comparison stopped unexpectedly.")

    def test_missing_packages(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.temp.parent) as stub:
            Path(stub, "duckdb.py").write_text("raise ImportError('not installed')", encoding="utf-8")
            with mock.patch.dict(os.environ, {"PYTHONPATH": stub}):
                self.assertIn("requirements-impact.txt", self.fails(self.zip, 503))
                self.assertTrue(engine.build_zip(self.book))


@unittest.skipUnless(READY, "openpyxl, tzdata, duckdb and pydantic required")
class EndpointTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.xlsx = (BUILDER_DIR / "Network.xlsx").read_bytes()
        cls.book = engine.parse_xlsx(cls.xlsx)
        cls.zip = engine.build_zip(cls.book)

    def setUp(self) -> None:
        self.server = builder_server.bind_local_server(0)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def post(self, path: str = "/api/compare", headers: dict[str, str] | None = None, **changes):
        payload = {"workbook": self.book, "baselineBase64": b64(self.zip), "baselineName": "old.zip", "date": DAY}
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=90)
        self.addCleanup(connection.close)
        connection.request("POST", path, json.dumps({**payload, **changes}), headers or {})
        response = connection.getresponse()
        self.assertEqual(response.getheader("Cache-Control"), "no-store")
        return response.status, response.read()

    def test_zip_and_workbook_baselines_agree(self) -> None:
        status, body = self.post()
        self.assertEqual(status, 200, body)
        self.assertEqual(self.post(baselineBase64=b64(self.xlsx), baselineName="old.xlsx"), (200, body))

    def test_errors_are_json(self) -> None:
        invalid = copy.deepcopy(self.book)
        invalid["Times"][1][2] = "soon"
        demo = (BUILDER_DIR / "Demo.xlsx").read_bytes()  # Contains two errors on purpose.
        for expected, changes in (
            (422, {"workbook": invalid}),
            (422, {"baselineBase64": b64(demo), "baselineName": "Demo.xlsx"}),
            (422, {"baselineName": "zip-named.xlsx"}),
            (422, {"baselineBase64": b64(self.xlsx)}),
            (400, {"workbook": []}),
            (400, {"date": "2027-02-30"}),
        ):
            with self.subTest(changes=list(changes)):
                status, body = self.post(**changes)
                self.assertEqual(status, expected, body)
                reply = json.loads(body)
                self.assertEqual(list(reply), ["error"])
                self.assertIsInstance(reply["error"], str)

    def test_cross_site_is_refused(self) -> None:
        self.assertEqual(self.post(headers={"Origin": "https://example.org"})[0], 403)

    def test_largest_baseline_is_not_refused_for_its_size(self) -> None:
        padded = io.BytesIO(self.zip)
        with zipfile.ZipFile(padded, "a") as archive:
            archive.writestr("extra.bin", bytes(8 * 1024 * 1024 - len(self.zip) - 1000))
        self.assertEqual(self.post(baselineBase64=b64(padded.getvalue()))[0], 200)

    def test_export_limit_and_result_are_unchanged(self) -> None:
        self.assertEqual(self.post("/api/export"), (200, self.zip))
        self.assertEqual(self.post("/api/export", baselineBase64="A" * builder_server.MAX_JSON_BYTES)[0], 413)

    def test_server_does_not_load_optional_packages(self) -> None:
        code = "import sys, server, impact; print({'duckdb', 'pydantic', 'transitlens'} & set(sys.modules))"
        done = subprocess.run([sys.executable, "-c", code], cwd=BUILDER_DIR, capture_output=True, text=True)
        self.assertEqual(done.stdout.strip(), "set()", done.stderr)


if __name__ == "__main__":
    unittest.main()
