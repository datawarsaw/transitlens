"""Regression tests for engine.plausibility_warnings (nonblocking warnings)."""

import unittest
from copy import deepcopy
from datetime import date, time
from io import BytesIO

from openpyxl import Workbook

if __package__:
    from . import engine
else:
    import engine


def _base_workbook():
    """Build a minimal valid workbook as a parsed book dict."""
    return {
        "Agency": [
            ["agency_id", "agency_name", "agency_url", "agency_timezone"],
            ["0001", "Test Agency", "https://example.org/", "Europe/Warsaw"],
        ],
        "Stops": [
            ["stop_id", "stop_name", "stop_lat", "stop_lon"],
            ["001", "West", "52.01", "21.00"],
            ["002", "Central", "52.02", "21.01"],
            ["003", "Museum", "52.03", "21.02"],
        ],
        "Routes": [
            ["route_id", "route_short_name", "route_type"],
            ["07", "07", "3"],
        ],
        "Service dates": [
            ["service_id", "date"],
            ["20270108", "20990101"],
        ],
        "Times": [
            ["Stop ID", "Stop", "Trip 01", "Trip 02"],
            ["001", "West", "08:00", "08:30"],
            ["002", "Central", "08:12", "08:42"],
            ["003", "Museum", "08:24", "08:54"],
        ],
    }


def _codes(warnings):
    return [(w["sheet"], w["cell"], w["code"]) for w in warnings]


class PlausibilityWarningTests(unittest.TestCase):

    def test_clean_book_has_no_warnings(self):
        book = _base_workbook()
        self.assertEqual(engine.plausibility_warnings(book), [])

    def test_zero_zero_stop_flagged(self):
        book = _base_workbook()
        book["Stops"][1][2] = "0"
        book["Stops"][1][3] = "0"
        warnings = engine.plausibility_warnings(book)
        self.assertCountEqual(_codes(warnings), [
            ("Stops", "C2", "zero_coordinates"),
            ("Stops", "D2", "zero_coordinates"),
        ])
        for w in warnings:
            self.assertTrue(w["message"])

    def test_zero_zero_with_decimal_notation_flagged(self):
        book = _base_workbook()
        book["Stops"][2][2] = "0.0"
        book["Stops"][2][3] = "-0.000"
        warnings = engine.plausibility_warnings(book)
        cells = {w["cell"] for w in warnings if w["code"] == "zero_coordinates"}
        self.assertEqual(cells, {"C3", "D3"})

    def test_nonzero_coordinates_not_flagged(self):
        book = _base_workbook()
        book["Stops"][1][2] = "0"
        book["Stops"][1][3] = "21.00"  # lat=0 but lon!=0 -- not 0,0
        warnings = engine.plausibility_warnings(book)
        self.assertEqual([w for w in warnings if w["code"] == "zero_coordinates"], [])

    def test_past_service_date_flagged(self):
        book = _base_workbook()
        book["Service dates"][1][1] = "20200101"
        warnings = engine.plausibility_warnings(book)
        self.assertCountEqual(_codes(warnings), [("Service dates", "B2", "past_date")])

    def test_future_service_date_not_flagged(self):
        book = _base_workbook()
        book["Service dates"][1][1] = "20990101"
        warnings = engine.plausibility_warnings(book)
        self.assertEqual([w for w in warnings if w["code"] == "past_date"], [])

    def test_agency_midnight(self):
        from datetime import datetime, timezone
        from unittest.mock import patch
        book = _base_workbook()
        book["Service dates"][1][1] = "20270108"
        instant = datetime(2027, 1, 8, 23, 0, tzinfo=timezone.utc)
        class Clock(datetime):
            @classmethod
            def now(cls, tz=None):
                return instant.astimezone(tz)
        with patch.object(engine, "datetime", Clock):
            for zone, past in (("Europe/Warsaw", True), ("America/New_York", False)):
                book["Agency"][1][3] = zone
                self.assertEqual(bool(engine.plausibility_warnings(book)), past)

    def test_today_service_date_not_flagged(self):
        book = _base_workbook()
        today = engine.datetime.now(engine.ZoneInfo("Europe/Warsaw")).date()
        book["Service dates"][1][1] = f"{today.year:04d}{today.month:02d}{today.day:02d}"
        warnings = engine.plausibility_warnings(book)
        self.assertEqual([w for w in warnings if w["code"] == "past_date"], [])

    def test_invalid_date_string_not_flagged_as_past(self):
        book = _base_workbook()
        book["Service dates"][1][1] = "not-a-date"
        warnings = engine.plausibility_warnings(book)
        self.assertEqual([w for w in warnings if w["code"] == "past_date"], [])

    def test_identical_trip_times_flagged(self):
        book = _base_workbook()
        # Make Trip 02 have the same time at every stop
        for r in range(1, 4):
            book["Times"][r][3] = "09:00"
        warnings = engine.plausibility_warnings(book)
        self.assertCountEqual(_codes(warnings), [("Times", "D1", "identical_times")])

    def test_identical_times_with_overnight_values(self):
        book = _base_workbook()
        # Overnight trip: all stops at 24:30 (next day)
        for r in range(1, 4):
            book["Times"][r][2] = "24:30"
        warnings = engine.plausibility_warnings(book)
        codes = _codes(warnings)
        self.assertIn(("Times", "C1", "identical_times"), codes)

    def test_identical_times_with_leading_zero_ids(self):
        book = _base_workbook()
        # Leading-zero stop IDs should not affect trip-time comparison
        book["Stops"][1][0] = "0001"
        book["Stops"][2][0] = "0002"
        book["Stops"][3][0] = "0003"
        book["Times"][1][0] = "0001"
        book["Times"][2][0] = "0002"
        book["Times"][3][0] = "0003"
        for r in range(1, 4):
            book["Times"][r][3] = "10:00"
        warnings = engine.plausibility_warnings(book)
        self.assertIn(("Times", "D1", "identical_times"), _codes(warnings))

    def test_identical_times_compare_clock_values_not_text(self):
        book = _base_workbook()
        for r, value in enumerate(("9:00", "09:00", "09:00:00"), 1):
            book["Times"][r][3] = value
        warning, = engine.plausibility_warnings(book)
        self.assertEqual((warning["cell"], warning["code"]), ("D1", "identical_times"))
        self.assertIn("Trip 02", warning["message"])
        self.assertIn("09:00:00", warning["message"])

    def test_identical_text_that_is_not_a_time_not_flagged(self):
        book = _base_workbook()
        for r in range(1, 4):
            book["Times"][r][3] = "later"
        self.assertEqual(engine.plausibility_warnings(book), [])

    def test_single_stop_trip_not_flagged(self):
        book = _base_workbook()
        del book["Times"][2:]
        self.assertEqual(engine.plausibility_warnings(book), [])

    def test_past_date_message_does_not_claim_whole_feed_is_inactive(self):
        book = _base_workbook()
        book["Service dates"].insert(1, ["20270108", "20200101"])
        warning, = engine.plausibility_warnings(book)
        self.assertEqual(warning["cell"], "B2")
        self.assertNotIn("feed", warning["message"])

    def test_malformed_cells_do_not_hide_later_warnings(self):
        book = _base_workbook()
        book["Stops"][1][2:] = ["sNaN", "0"]
        book["Stops"][2][2:] = [0, None]
        book["Stops"][3][2:] = ["0", "0"]
        book["Service dates"] = [["service_id", "date"], None, ["x", 20200101], ["x", "20200101"]]
        for r in range(1, 4):
            book["Times"][r][3] = "09:00"
        self.assertCountEqual(_codes(engine.plausibility_warnings(book)), [
            ("Stops", "C4", "zero_coordinates"), ("Stops", "D4", "zero_coordinates"),
            ("Service dates", "B4", "past_date"), ("Times", "D1", "identical_times"),
        ])

    def test_oversized_header_is_bounded(self):
        book = _base_workbook()
        book["Times"] = [["x"] * 20_000, ["09:00"] * 20_000, ["09:00"] * 20_000]
        self.assertEqual(len(engine.plausibility_warnings(book)), engine._MAX_COLUMNS - 2)

    def test_partial_empty_trip_not_flagged(self):
        book = _base_workbook()
        book["Times"][1][3] = "09:00"
        book["Times"][2][3] = ""   # empty cell breaks "all identical"
        book["Times"][3][3] = "09:00"
        warnings = engine.plausibility_warnings(book)
        self.assertEqual([w for w in warnings if w["code"] == "identical_times"], [])

    def test_all_empty_trip_not_flagged(self):
        book = _base_workbook()
        for r in range(1, 4):
            book["Times"][r][3] = ""
        warnings = engine.plausibility_warnings(book)
        self.assertEqual([w for w in warnings if w["code"] == "identical_times"], [])

    def test_safe_on_non_dict_input(self):
        for bad in (None, "string", 42, [], b"bytes"):
            with self.subTest(input=type(bad).__name__):
                result = engine.plausibility_warnings(bad)
                self.assertIsInstance(result, list)

    def test_safe_on_missing_sheets(self):
        result = engine.plausibility_warnings({})
        self.assertEqual(result, [])
        result = engine.plausibility_warnings({"Stops": []})
        self.assertEqual(result, [])

    def test_safe_on_malformed_rows(self):
        book = _base_workbook()
        book["Stops"] = "not-a-list"
        book["Service dates"] = [["service_id", "date"], "not-a-row", [123]]
        book["Times"] = [["Stop ID", "Stop", "Trip 01"], None, 42]
        result = engine.plausibility_warnings(book)
        self.assertIsInstance(result, list)

    def test_safe_on_non_string_cells(self):
        book = _base_workbook()
        book["Stops"][1][2] = 12345  # int instead of str
        book["Stops"][1][3] = None
        book["Service dates"][1][1] = 20200101  # int
        book["Times"][1][2] = ["list"]
        result = engine.plausibility_warnings(book)
        self.assertIsInstance(result, list)

    def test_warnings_do_not_block_export(self):
        book = _base_workbook()
        book["Stops"][1][2] = "0"
        book["Stops"][1][3] = "0"
        book["Service dates"][1][1] = "20200101"
        for r in range(1, 4):
            book["Times"][r][3] = "09:00"
        warnings = engine.plausibility_warnings(book)
        self.assertGreater(len(warnings), 0)
        # validate() should still pass (warnings are nonblocking)
        self.assertEqual(engine.validate(book), [])
        # build_zip should succeed despite warnings
        zip_bytes = engine.build_zip(book)
        self.assertTrue(zip_bytes.startswith(b"PK"))

    def test_repeat_zip_deterministic_with_warnings(self):
        book = _base_workbook()
        book["Stops"][1][2] = "0"
        book["Stops"][1][3] = "0"
        first = engine.build_zip(book)
        second = engine.build_zip(deepcopy(book))
        self.assertEqual(first, second)

    def test_warning_dicts_have_required_keys(self):
        book = _base_workbook()
        book["Stops"][1][2] = "0"
        book["Stops"][1][3] = "0"
        warnings = engine.plausibility_warnings(book)
        self.assertGreater(len(warnings), 0)
        for w in warnings:
            self.assertIn("sheet", w)
            self.assertIn("cell", w)
            self.assertIn("code", w)
            self.assertIn("message", w)
            self.assertIsInstance(w["sheet"], str)
            self.assertIsInstance(w["cell"], str)
            self.assertIsInstance(w["code"], str)
            self.assertIsInstance(w["message"], str)

    def test_multiple_warnings_coexist(self):
        book = _base_workbook()
        book["Stops"][1][2] = "0"
        book["Stops"][1][3] = "0"
        book["Service dates"][1][1] = "20200101"
        for r in range(1, 4):
            book["Times"][r][2] = "07:00"
        warnings = engine.plausibility_warnings(book)
        codes = {w["code"] for w in warnings}
        self.assertIn("zero_coordinates", codes)
        self.assertIn("past_date", codes)
        self.assertIn("identical_times", codes)

    def test_no_warnings_on_valid_book_from_xlsx(self):
        """End-to-end: parse a real xlsx, confirm no false-positive warnings."""
        workbook = Workbook()
        agency = workbook.active
        agency.title = "Agency"
        agency.append(["agency_id", "agency_name", "agency_url", "agency_timezone"])
        agency.append(["0001", "Test", "https://example.org/", "Europe/Warsaw"])
        stops = workbook.create_sheet("Stops")
        stops.append(["stop_id", "stop_name", "stop_lat", "stop_lon"])
        stops.append(["001", "West", 52.01, 21.00])
        stops.append(["002", "Central", 52.02, 21.01])
        routes = workbook.create_sheet("Routes")
        routes.append(["route_id", "route_short_name", "route_type"])
        routes.append(["07", "07", 3])
        service = workbook.create_sheet("Service dates")
        service.append(["service_id", "date"])
        service.append(["20270108", date(2099, 1, 1)])
        times = workbook.create_sheet("Times")
        times.append(["Stop ID", "Stop", "Trip 01"])
        times.append(["001", "West", time(8, 0)])
        times.append(["002", "Central", time(8, 12)])
        buf = BytesIO()
        workbook.save(buf)
        workbook.close()
        book = engine.parse_xlsx(buf.getvalue())
        self.assertEqual(engine.plausibility_warnings(book), [])


if __name__ == "__main__":
    unittest.main()
