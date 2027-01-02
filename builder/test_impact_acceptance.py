"""Acceptance tests for the P3 Builder impact comparison endpoint POST /api/compare.

Contract under test (from the P3 brief):
  Request  JSON {"workbook": <same payload as /api/export>, "baselineBase64": <raw
           base64 of a prior GTFS ZIP or a valid Builder .xlsx>, "baselineName": str,
           "date": "YYYY-MM-DD"}
  Success  200 {"date", "before": {trips, departures, stops, routes},
           "after": same, "delta": same, "routes": [{id, before, after, delta}],
           "stops": [{id, before, after, delta}]}
           Route/stop values are departure counts on the selected date, only changed
           IDs are listed, and delta is the signed numeric after - before.
  Errors   non-2xx with a JSON {"error": string} body.

Interpretation choices (flagged for the endpoint implementer):
  * before/after "stops" is the number of distinct stops with at least one departure
    on the date; "routes" is the number of distinct routes with at least one active
    trip; "trips" is active trips; "departures" is total stop_times rows of active
    trips.
  * The baseline may be a GTFS ZIP or a Builder .xlsx; both are exercised here.

Run with either:
  python -m unittest builder/test_impact_acceptance.py -v
  .venv/Scripts/python.exe -m pytest builder/test_impact_acceptance.py -v
"""

from __future__ import annotations

import base64
import copy
import csv
import http.client
import io
import json
import sys
import threading
import unittest
import zipfile
from datetime import date
from pathlib import Path
from typing import Any

BUILDER_DIR = Path(__file__).resolve().parent
if str(BUILDER_DIR) not in sys.path:
    sys.path.insert(0, str(BUILDER_DIR))

try:
    import openpyxl  # type: ignore[import-untyped]
    import engine as real_engine  # type: ignore[import-not-found]
    import server as builder_server  # type: ignore[import-not-found]

    HAS_REAL_ENGINE = True
except ImportError:
    openpyxl = None
    real_engine = None
    builder_server = None
    HAS_REAL_ENGINE = False

NETWORK = BUILDER_DIR / "Network.xlsx"
HAS_NETWORK = NETWORK.is_file()

# Service dates used below (all inside the Network.xlsx calendar range):
#   2027-01-06 is a Wednesday: WKD is removed by a calendar_dates exception and
#     SAT does not run, so nothing is active (zero service).
#   2027-01-07 is a Thursday: only the WKD service runs (3 trips, 15 departures).
#   2027-01-09 is a Saturday: WKD is added by exception and SAT runs (4 trips, 20).
REMOVED_WEDNESDAY = "2027-01-06"
THURSDAY = "2027-01-07"
SATURDAY = "2027-01-09"


def _request(
    port: int,
    method: str,
    path: str,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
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


def _post_json(port: int, path: str, payload: Any, headers: dict[str, str] | None = None) -> tuple[int, dict[str, str], bytes]:
    req_headers = {"Content-Type": "application/json"}
    if headers:
        req_headers.update(headers)
    return _request(port, "POST", path, json.dumps(payload).encode("utf-8"), req_headers)


def _compare(port: int, workbook: Any, baseline: bytes, name: str, day: str) -> tuple[int, Any]:
    status, _, body = _post_json(
        port,
        "/api/compare",
        {
            "workbook": workbook,
            "baselineBase64": base64.b64encode(baseline).decode("ascii"),
            "baselineName": name,
            "date": day,
        },
    )
    try:
        payload = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        payload = None
    return status, payload


# ---------------------------------------------------------------------------
# Independent GTFS reader used to verify fixture expectations.
# Deliberately shares no code with the endpoint under test: it reads the ZIP
# produced by the existing, separately tested builder/engine.py.
# ---------------------------------------------------------------------------

def _csv_rows(archive: zipfile.ZipFile, name: str) -> list[dict[str, str]]:
    if name not in archive.namelist():
        return []
    text = archive.read(name).decode("utf-8-sig")
    return list(csv.DictReader(io.StringIO(text, newline="")))


def expected_counts(zip_bytes: bytes, iso_date: str) -> dict[str, Any]:
    """Active trips/departures/stops/routes plus per-route and per-stop departures."""
    ymd = iso_date.replace("-", "")
    day = date(int(ymd[:4]), int(ymd[4:6]), int(ymd[6:]))
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as archive:
        calendars = {
            row["service_id"]: (
                [row[k] == "1" for k in (
                    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")],
                row["start_date"],
                row["end_date"],
            )
            for row in _csv_rows(archive, "calendar.txt")
        }
        exceptions = {
            (row["service_id"], row["date"]): row["exception_type"]
            for row in _csv_rows(archive, "calendar_dates.txt")
        }
        active = set()
        for service_id, (weekdays, start, end) in calendars.items():
            runs = start <= ymd <= end and weekdays[day.weekday()]
            exception = exceptions.get((service_id, ymd))
            if exception == "2":
                runs = False
            elif exception == "1":
                runs = True
            if runs:
                active.add(service_id)
        for (service_id, exc_date), exception in exceptions.items():
            if exc_date == ymd and exception == "1":
                active.add(service_id)
        trips = [row for row in _csv_rows(archive, "trips.txt") if row["service_id"] in active]
        trip_ids = {row["trip_id"] for row in trips}
        route_of = {row["trip_id"]: row["route_id"] for row in trips}
        stop_times = [row for row in _csv_rows(archive, "stop_times.txt") if row["trip_id"] in trip_ids]

    per_route: dict[str, int] = {}
    per_stop: dict[str, int] = {}
    for row in stop_times:
        route_id = route_of[row["trip_id"]]
        per_route[route_id] = per_route.get(route_id, 0) + 1
        per_stop[row["stop_id"]] = per_stop.get(row["stop_id"], 0) + 1
    return {
        "trips": len(trips),
        "departures": len(stop_times),
        "stops": len(per_stop),
        "routes": len(per_route),
        "per_route": per_route,
        "per_stop": per_stop,
    }


def _added_trip_workbook(book: dict[str, list[list[str]]]) -> dict[str, list[list[str]]]:
    """Network.xlsx plus Trip 05 (R07/WKD) serving stops 005 and 006: +1 trip, +2 departures."""
    modified = copy.deepcopy(book)
    times = modified["Times"]
    times[0].append("Trip 05")
    for row in times[1:]:
        row.append("-")
    for row in times[1:]:
        if row[0] == "005":
            row[6] = "11:00"
        elif row[0] == "006":
            row[6] = "11:10"
    modified["Trips"].append(["Trip 05", "R07", "WKD"])
    return modified


def _removed_trip_workbook(book: dict[str, list[list[str]]]) -> dict[str, list[list[str]]]:
    """Network.xlsx without the last trip column (Trip 04, R22/SAT)."""
    removed = copy.deepcopy(book)
    for row in removed["Times"]:
        del row[5]
    removed["Trips"] = [row for row in removed["Trips"] if row[0] != "Trip 04"]
    return removed


def _exception_changed_workbook(book: dict[str, list[list[str]]]) -> dict[str, list[list[str]]]:
    """Network.xlsx without the WKD 2027-01-06 removal exception.

    On 2027-01-06 the baseline feed has zero active service (WKD removed by
    exception, SAT not running on Wednesdays); this workbook runs WKD that day.
    """
    changed = copy.deepcopy(book)
    del changed["Service dates"][1]  # ["WKD", "20270106", "2"]
    return changed


@unittest.skipUnless(HAS_REAL_ENGINE and HAS_NETWORK, "openpyxl, builder/engine.py and Network.xlsx required")
class CompareFixtureTests(unittest.TestCase):
    """Verify the fixture expectations themselves before any HTTP call."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.book = real_engine.parse_xlsx(NETWORK.read_bytes())
        cls.baseline_zip = real_engine.build_zip(cls.book)
        cls.added = _added_trip_workbook(cls.book)
        cls.removed = _removed_trip_workbook(cls.book)
        cls.exception_changed = _exception_changed_workbook(cls.book)
        cls.exception_zip = real_engine.build_zip(cls.exception_changed)

    def test_fixture_workbooks_are_valid(self) -> None:
        for name, book in (
            ("network", self.book),
            ("added", self.added),
            ("removed", self.removed),
            ("exception_changed", self.exception_changed),
        ):
            with self.subTest(workbook=name):
                self.assertEqual(real_engine.validate(book), [])

    def test_fixture_counts_match_independent_reader(self) -> None:
        # Numbers verified against engine.build_zip output at commit 2cc4b21.
        thursday = expected_counts(self.baseline_zip, THURSDAY)
        self.assertEqual(
            {k: thursday[k] for k in ("trips", "departures", "stops", "routes")},
            {"trips": 3, "departures": 15, "stops": 5, "routes": 2},
        )
        self.assertEqual(thursday["per_route"], {"R07": 11, "R22": 4})
        self.assertEqual(
            thursday["per_stop"], {"001": 5, "002": 4, "003": 3, "004": 2, "006": 1}
        )
        saturday = expected_counts(self.baseline_zip, SATURDAY)
        self.assertEqual(
            {k: saturday[k] for k in ("trips", "departures", "stops", "routes")},
            {"trips": 4, "departures": 20, "stops": 5, "routes": 2},
        )
        self.assertEqual(saturday["per_route"], {"R07": 11, "R22": 9})
        added = expected_counts(real_engine.build_zip(self.added), THURSDAY)
        self.assertEqual(
            {k: added[k] for k in ("trips", "departures", "stops", "routes")},
            {"trips": 4, "departures": 17, "stops": 6, "routes": 2},
        )
        self.assertEqual(added["per_route"]["R07"], 13)
        self.assertEqual(added["per_stop"]["005"], 1)
        self.assertEqual(added["per_stop"]["006"], 2)
        removed = expected_counts(real_engine.build_zip(self.removed), SATURDAY)
        self.assertEqual(
            {k: removed[k] for k in ("trips", "departures", "stops", "routes")},
            {"trips": 3, "departures": 15, "stops": 5, "routes": 2},
        )
        self.assertEqual(removed["per_route"], {"R07": 11, "R22": 4})

    def test_zero_service_date_and_exception_change_counts(self) -> None:
        # 2027-01-06: WKD removed by exception, SAT idle -> nothing active.
        zero = expected_counts(self.baseline_zip, REMOVED_WEDNESDAY)
        self.assertEqual(
            {k: zero[k] for k in ("trips", "departures", "stops", "routes")},
            {"trips": 0, "departures": 0, "stops": 0, "routes": 0},
        )
        self.assertEqual(zero["per_route"], {})
        self.assertEqual(zero["per_stop"], {})
        # Same date with the removal exception deleted: WKD runs as on a Thursday.
        active = expected_counts(self.exception_zip, REMOVED_WEDNESDAY)
        self.assertEqual(
            {k: active[k] for k in ("trips", "departures", "stops", "routes")},
            {"trips": 3, "departures": 15, "stops": 5, "routes": 2},
        )
        self.assertEqual(active["per_route"], {"R07": 11, "R22": 4})
        self.assertEqual(
            active["per_stop"], {"001": 5, "002": 4, "003": 3, "004": 2, "006": 1}
        )


@unittest.skipUnless(HAS_REAL_ENGINE and HAS_NETWORK, "openpyxl, builder/engine.py and Network.xlsx required")
class CompareEndpointTests(unittest.TestCase):
    """HTTP integration tests for POST /api/compare against the real engine."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.book = real_engine.parse_xlsx(NETWORK.read_bytes())
        cls.network_xlsx = NETWORK.read_bytes()
        cls.baseline_zip = real_engine.build_zip(cls.book)
        cls.added = _added_trip_workbook(cls.book)
        cls.removed = _removed_trip_workbook(cls.book)
        cls.exception_changed = _exception_changed_workbook(cls.book)
        cls.exception_zip = real_engine.build_zip(cls.exception_changed)

    def setUp(self) -> None:
        self.srv = builder_server.bind_local_server(0, base_dir=BUILDER_DIR)
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.srv.server_port

    def tearDown(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()
        self.thread.join(timeout=5)

    # -- helpers ------------------------------------------------------------
    def require_endpoint(self) -> None:
        """Fail loudly while POST /api/compare does not exist yet.

        Without this guard the error-case tests below would pass vacuously
        against the 404 'Unknown API endpoint' reply.
        """
        status, payload = _compare(self.port, self.book, self.baseline_zip, "network.zip", THURSDAY)
        self.assertEqual(status, 200, f"POST /api/compare is not available yet: {payload}")

    def assertError(self, status: int, payload: Any) -> None:
        self.assertFalse(200 <= status < 300, f"Expected a non-2xx error, got {status}: {payload}")
        self.assertIsInstance(payload, dict)
        self.assertIsInstance(payload.get("error"), str)
        self.assertTrue(payload["error"].strip())

    def assertCompareShape(self, payload: Any, day: str) -> None:
        self.assertIsInstance(payload, dict)
        self.assertEqual(payload.get("date"), day)
        for side in ("before", "after", "delta"):
            self.assertIn(side, payload)
            self.assertEqual(
                set(payload[side]), {"trips", "departures", "stops", "routes"}
            )
        for key in ("trips", "departures", "stops", "routes"):
            before, after, delta = (payload[side][key] for side in ("before", "after", "delta"))
            self.assertIsInstance(before, int)
            self.assertIsInstance(after, int)
            self.assertIsInstance(delta, (int, float))
            self.assertEqual(delta, after - before, f"delta.{key} must be after - before")
        for collection in ("routes", "stops"):
            self.assertIsInstance(payload[collection], list)
            for item in payload[collection]:
                self.assertEqual(set(item), {"id", "before", "after", "delta"})
                self.assertIsInstance(item["id"], str)
                self.assertEqual(item["delta"], item["after"] - item["before"])
                self.assertNotEqual(item["delta"], 0, "only changed IDs may be listed")

    def assertSummary(self, payload: Any, side: str, expected: dict[str, Any]) -> None:
        self.assertEqual(
            {k: payload[side][k] for k in ("trips", "departures", "stops", "routes")},
            {k: expected[k] for k in ("trips", "departures", "stops", "routes")},
        )

    def assertChanges(self, payload: Any, collection: str, expected: dict[str, tuple[int, int]]) -> None:
        actual = {item["id"]: (item["before"], item["after"]) for item in payload[collection]}
        self.assertEqual(actual, expected)

    # -- success cases --------------------------------------------------------
    def test_self_compare_with_zip_baseline(self) -> None:
        status, payload = _compare(self.port, self.book, self.baseline_zip, "network.zip", THURSDAY)
        self.assertEqual(status, 200, payload)
        self.assertCompareShape(payload, THURSDAY)
        expected = expected_counts(self.baseline_zip, THURSDAY)
        self.assertSummary(payload, "before", expected)
        self.assertSummary(payload, "after", expected)
        self.assertEqual(
            payload["delta"], {"trips": 0, "departures": 0, "stops": 0, "routes": 0}
        )
        self.assertEqual(payload["routes"], [])
        self.assertEqual(payload["stops"], [])

    def test_self_compare_with_xlsx_baseline(self) -> None:
        status, payload = _compare(self.port, self.book, self.network_xlsx, "Network.xlsx", THURSDAY)
        self.assertEqual(status, 200, payload)
        self.assertCompareShape(payload, THURSDAY)
        expected = expected_counts(self.baseline_zip, THURSDAY)
        self.assertSummary(payload, "before", expected)
        self.assertSummary(payload, "after", expected)
        self.assertEqual(payload["routes"], [])
        self.assertEqual(payload["stops"], [])

    def test_zip_and_xlsx_baselines_agree(self) -> None:
        status_zip, payload_zip = _compare(self.port, self.book, self.baseline_zip, "network.zip", SATURDAY)
        status_xlsx, payload_xlsx = _compare(self.port, self.book, self.network_xlsx, "Network.xlsx", SATURDAY)
        self.assertEqual(status_zip, 200, payload_zip)
        self.assertEqual(status_xlsx, 200, payload_xlsx)
        self.assertEqual(payload_zip["before"], payload_xlsx["before"])

    def test_added_trip_and_two_stop_departures(self) -> None:
        status, payload = _compare(self.port, self.added, self.baseline_zip, "network.zip", THURSDAY)
        self.assertEqual(status, 200, payload)
        self.assertCompareShape(payload, THURSDAY)
        before = expected_counts(self.baseline_zip, THURSDAY)
        after = expected_counts(real_engine.build_zip(self.added), THURSDAY)
        self.assertSummary(payload, "before", before)
        self.assertSummary(payload, "after", after)
        self.assertEqual(
            payload["delta"], {"trips": 1, "departures": 2, "stops": 1, "routes": 0}
        )
        self.assertChanges(payload, "routes", {"R07": (11, 13)})
        self.assertChanges(payload, "stops", {"005": (0, 1), "006": (1, 2)})

    def test_removed_trip(self) -> None:
        status, payload = _compare(self.port, self.removed, self.baseline_zip, "network.zip", SATURDAY)
        self.assertEqual(status, 200, payload)
        self.assertCompareShape(payload, SATURDAY)
        before = expected_counts(self.baseline_zip, SATURDAY)
        after = expected_counts(real_engine.build_zip(self.removed), SATURDAY)
        self.assertSummary(payload, "before", before)
        self.assertSummary(payload, "after", after)
        self.assertEqual(
            payload["delta"], {"trips": -1, "departures": -5, "stops": 0, "routes": 0}
        )
        self.assertChanges(payload, "routes", {"R22": (9, 4)})
        self.assertChanges(
            payload,
            "stops",
            {"001": (6, 5), "002": (6, 4), "003": (4, 3), "006": (2, 1)},
        )

    def test_zero_active_service_date(self) -> None:
        """2027-01-06 has no active service in Network.xlsx: all counts are zero."""
        status, payload = _compare(
            self.port, self.book, self.baseline_zip, "network.zip", REMOVED_WEDNESDAY
        )
        self.assertEqual(status, 200, payload)
        self.assertCompareShape(payload, REMOVED_WEDNESDAY)
        zeros = {"trips": 0, "departures": 0, "stops": 0, "routes": 0}
        self.assertEqual(payload["before"], zeros)
        self.assertEqual(payload["after"], zeros)
        self.assertEqual(payload["delta"], zeros)
        self.assertEqual(payload["routes"], [])
        self.assertEqual(payload["stops"], [])

    def test_exception_change_zero_vs_active_same_date(self) -> None:
        """One side zero, the other active on 2027-01-06, via the exception change."""
        active = expected_counts(self.exception_zip, REMOVED_WEDNESDAY)
        zero = {"trips": 0, "departures": 0, "stops": 0, "routes": 0}

        with self.subTest(direction="before zero, after active"):
            status, payload = _compare(
                self.port, self.exception_changed, self.baseline_zip, "network.zip",
                REMOVED_WEDNESDAY,
            )
            self.assertEqual(status, 200, payload)
            self.assertCompareShape(payload, REMOVED_WEDNESDAY)
            self.assertEqual(payload["before"], zero)
            self.assertSummary(payload, "after", active)
            self.assertEqual(
                payload["delta"], {"trips": 3, "departures": 15, "stops": 5, "routes": 2}
            )
            self.assertChanges(payload, "routes", {"R07": (0, 11), "R22": (0, 4)})
            self.assertChanges(
                payload,
                "stops",
                {"001": (0, 5), "002": (0, 4), "003": (0, 3), "004": (0, 2), "006": (0, 1)},
            )

        with self.subTest(direction="before active, after zero"):
            status, payload = _compare(
                self.port, self.book, self.exception_zip, "exception-changed.zip",
                REMOVED_WEDNESDAY,
            )
            self.assertEqual(status, 200, payload)
            self.assertCompareShape(payload, REMOVED_WEDNESDAY)
            self.assertSummary(payload, "before", active)
            self.assertEqual(payload["after"], zero)
            self.assertEqual(
                payload["delta"], {"trips": -3, "departures": -15, "stops": -5, "routes": -2}
            )
            self.assertChanges(payload, "routes", {"R07": (11, 0), "R22": (4, 0)})
            self.assertChanges(
                payload,
                "stops",
                {"001": (5, 0), "002": (4, 0), "003": (3, 0), "004": (2, 0), "006": (1, 0)},
            )

    def test_results_are_not_stale_across_requests(self) -> None:
        status, first = _compare(self.port, self.book, self.baseline_zip, "network.zip", THURSDAY)
        self.assertEqual(status, 200, first)
        self.assertEqual(first["delta"]["trips"], 0)

        status, second = _compare(self.port, self.added, self.baseline_zip, "network.zip", THURSDAY)
        self.assertEqual(status, 200, second)
        self.assertEqual(second["delta"]["trips"], 1)
        self.assertEqual(second["delta"]["departures"], 2)

        status, third = _compare(self.port, self.book, self.baseline_zip, "network.zip", THURSDAY)
        self.assertEqual(status, 200, third)
        self.assertEqual(third, first)

    # -- error cases ----------------------------------------------------------
    def test_invalid_baseline_rejected(self) -> None:
        self.require_endpoint()
        not_a_feed = io.BytesIO()
        with zipfile.ZipFile(not_a_feed, "w") as archive:
            archive.writestr("random.txt", "not a GTFS feed\n")
        cases = {
            "garbage bytes": b"this is neither a GTFS zip nor an xlsx workbook",
            "non-GTFS zip": not_a_feed.getvalue(),
            "empty baseline": b"",
        }
        for label, baseline in cases.items():
            with self.subTest(case=label):
                status, payload = _compare(self.port, self.book, baseline, "baseline.zip", THURSDAY)
                self.assertError(status, payload)

        status, _, body = _post_json(
            self.port,
            "/api/compare",
            {
                "workbook": self.book,
                "baselineBase64": "!!!not-valid-base64!!!",
                "baselineName": "baseline.zip",
                "date": THURSDAY,
            },
        )
        self.assertError(status, json.loads(body))

    def test_invalid_date_rejected(self) -> None:
        self.require_endpoint()
        for bad_date in ("2027-13-01", "2027-02-30", "20270107", "07-01-2027", "", "yesterday"):
            with self.subTest(date=bad_date):
                status, payload = _compare(self.port, self.book, self.baseline_zip, "network.zip", bad_date)
                self.assertError(status, payload)

    def test_invalid_workbook_rejected(self) -> None:
        self.require_endpoint()
        broken = copy.deepcopy(self.book)
        broken["Times"][2][2] = "07:00"  # Trip 01 reaches 002 before it leaves 001.
        self.assertTrue(real_engine.validate(broken))
        status, payload = _compare(self.port, broken, self.baseline_zip, "network.zip", THURSDAY)
        self.assertError(status, payload)

        missing_sheet = {k: v for k, v in self.book.items() if k != "Times"}
        status, payload = _compare(self.port, missing_sheet, self.baseline_zip, "network.zip", THURSDAY)
        self.assertError(status, payload)

        status, payload = _compare(self.port, "not-a-workbook", self.baseline_zip, "network.zip", THURSDAY)
        self.assertError(status, payload)

    def test_missing_required_fields_rejected(self) -> None:
        self.require_endpoint()
        full = {
            "workbook": self.book,
            "baselineBase64": base64.b64encode(self.baseline_zip).decode("ascii"),
            "baselineName": "network.zip",
            "date": THURSDAY,
        }
        for field in ("workbook", "baselineBase64", "date"):
            with self.subTest(missing=field):
                payload = {k: v for k, v in full.items() if k != field}
                status, _, body = _post_json(self.port, "/api/compare", payload)
                self.assertError(status, json.loads(body))

        status, _, body = _request(
            self.port, "POST", "/api/compare", b"not json",
            {"Content-Type": "application/json"},
        )
        self.assertError(status, json.loads(body))


@unittest.skipUnless(HAS_REAL_ENGINE and HAS_NETWORK, "openpyxl, builder/engine.py and Network.xlsx required")
class CompareSecurityAndRegressionTests(unittest.TestCase):
    """Local-only safety limits and proof that existing export keeps working."""

    def setUp(self) -> None:
        self.book = real_engine.parse_xlsx(NETWORK.read_bytes())
        self.baseline_zip = real_engine.build_zip(self.book)

    def _start(self, **kwargs: Any) -> None:
        self.srv = builder_server.BuilderHTTPServer(
            ("127.0.0.1", 0),
            builder_server.BuilderRequestHandler,
            base_dir=BUILDER_DIR,
            engine_module=real_engine,
            **kwargs,
        )
        self.thread = threading.Thread(target=self.srv.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.srv.server_port

    def tearDown(self) -> None:
        self.srv.shutdown()
        self.srv.server_close()
        self.thread.join(timeout=5)

    def _compare_payload(self) -> dict[str, Any]:
        return {
            "workbook": self.book,
            "baselineBase64": base64.b64encode(self.baseline_zip).decode("ascii"),
            "baselineName": "network.zip",
            "date": THURSDAY,
        }

    def test_cross_origin_and_bad_host_rejected(self) -> None:
        self._start()
        status, _, body = _post_json(
            self.port, "/api/compare", self._compare_payload(),
            {"Origin": "https://evil.example"},
        )
        self.assertEqual(status, 403)
        self.assertIn(b"cross-origin", body.lower())

        status, _, _ = _post_json(
            self.port, "/api/compare", self._compare_payload(),
            {"Sec-Fetch-Site": "cross-site"},
        )
        self.assertEqual(status, 403)

        status, _, _ = _request(
            self.port, "POST", "/api/compare",
            json.dumps(self._compare_payload()).encode("utf-8"),
            {"Host": "evil.local:8765", "Content-Type": "application/json"},
        )
        self.assertEqual(status, 403)

    def test_json_size_limit_enforced(self) -> None:
        self._start(max_json_bytes=4096)
        # Guard: the route must exist, otherwise the replies below are meaningless.
        status, _, _ = _post_json(self.port, "/api/compare", {})
        self.assertNotEqual(status, 404, "POST /api/compare is not available yet")
        # The compare route allows the JSON limit plus room for the base64
        # baseline (builder/impact.py MAX_BASELINE_BASE64); stay independent of
        # the exact constant but never underestimate the route's limit.
        try:
            import impact  # type: ignore[import-not-found]
        except ImportError:
            self.skipTest("builder/impact.py is not importable; compare body limit is unknown")
        limit = 4096 + impact.MAX_BASELINE_BASE64
        status, _, body = _request(
            self.port, "POST", "/api/compare", b"X" * (limit + 1024),
            {"Content-Type": "application/json"},
        )
        self.assertEqual(status, 413)
        self.assertIn(b"limit", body.lower())

    def test_export_and_validate_still_work_after_compare(self) -> None:
        self._start()
        status, payload = _compare(self.port, self.book, self.baseline_zip, "network.zip", THURSDAY)
        self.assertEqual(status, 200, payload)

        status, _, body = _post_json(self.port, "/api/validate", {"workbook": self.book})
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["valid"])

        status, headers, zip_bytes = _post_json(self.port, "/api/export", {"workbook": self.book})
        self.assertEqual(status, 200)
        self.assertEqual(headers["content-type"], "application/zip")
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as archive:
            self.assertIn("stop_times.txt", archive.namelist())
            exported_stop_times = archive.read("stop_times.txt")
        with zipfile.ZipFile(io.BytesIO(self.baseline_zip)) as archive:
            self.assertEqual(exported_stop_times, archive.read("stop_times.txt"))


if __name__ == "__main__":
    unittest.main()
