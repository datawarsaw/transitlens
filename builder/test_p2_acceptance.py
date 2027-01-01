"""Acceptance tests for the P2 Excel contract v1 and its synthetic Network.xlsx."""

from __future__ import annotations

import csv
import unittest
from copy import deepcopy
from datetime import time, timedelta
from io import BytesIO, StringIO
from pathlib import Path
from xml.etree.ElementTree import canonicalize
from zipfile import ZipFile

from openpyxl import Workbook
from openpyxl.utils import get_column_letter

if __package__:
    from . import engine, make_p2_sample
else:
    import engine
    import make_p2_sample

BUILDER_DIR = Path(__file__).resolve().parent
NETWORK = BUILDER_DIR / "Network.xlsx"
REQUIRED_SHEETS = ("Agency", "Stops", "Routes", "Service dates", "Times")
OPTIONAL_SHEETS = ("Trips", "Calendar")
P2_ENGINE = hasattr(engine, "REQUIRED_SHEETS") and hasattr(engine, "OPTIONAL_SHEETS")


def parsed_network():
    return engine.parse_xlsx(NETWORK.read_bytes())


def csv_rows(archive, filename):
    text = archive.read(filename).decode("utf-8-sig")
    return list(csv.DictReader(StringIO(text, newline="")))


def issue_keys(book):
    return {(item["sheet"], item["cell"], item["code"]) for item in engine.validate(book)}


def warning_keys(book):
    warnings = engine.plausibility_warnings(book)
    assert isinstance(warnings, list)
    return {(item["sheet"], item["cell"], item["code"]) for item in warnings}


def workbook_bytes(book, changes=None):
    workbook = Workbook()
    workbook.remove(workbook.active)
    for name, rows in book.items():
        sheet = workbook.create_sheet(name)
        for row in rows:
            sheet.append(row)
    if changes:
        changes(workbook)
    output = BytesIO()
    workbook.save(output)
    workbook.close()
    return output.getvalue()


def package_parts(data):
    """Return each XML part in canonical form, in package order.

    Raw bytes depend on the zlib build and on whether openpyxl finds lxml.
    """
    with ZipFile(BytesIO(data)) as archive:
        return [
            (name, canonicalize(archive.read(name).decode("utf-8"), rewrite_prefixes=True))
            for name in archive.namelist()
        ]


class SampleGeneratorTests(unittest.TestCase):
    def test_on_disk_sample_matches_fresh_generator_output(self):
        workbook = make_p2_sample.make_workbook()
        try:
            data = make_p2_sample.serialized_workbook(workbook)
        finally:
            workbook.close()
        make_p2_sample.check_sample(data)
        self.assertEqual(package_parts(data), package_parts(NETWORK.read_bytes()))
        self.assertEqual(engine.parse_xlsx(data), parsed_network())
        self.assertEqual(engine.build_zip(engine.parse_xlsx(data)), engine.build_zip(parsed_network()))


class LegacyCompatibilityTests(unittest.TestCase):
    def test_example_keeps_legacy_six_file_feed_and_overnight_times(self):
        book = engine.parse_xlsx((BUILDER_DIR / "Example.xlsx").read_bytes())
        self.assertEqual(list(book), list(REQUIRED_SHEETS))
        self.assertEqual(engine.validate(book), [])
        first = engine.build_zip(book)
        self.assertEqual(first, engine.build_zip(deepcopy(book)))
        with ZipFile(BytesIO(first)) as archive:
            self.assertEqual(
                archive.namelist(),
                ["agency.txt", "stops.txt", "routes.txt", "calendar_dates.txt", "trips.txt", "stop_times.txt"],
            )
            self.assertIn("24:18:00", archive.read("stop_times.txt").decode("utf-8"))
            dates = csv_rows(archive, "calendar_dates.txt")
            self.assertTrue(dates)
            self.assertEqual({row["exception_type"] for row in dates}, {"1"})

    def test_demo_keeps_legacy_error_cells_and_correction_flow(self):
        book = engine.parse_xlsx((BUILDER_DIR / "Demo.xlsx").read_bytes())
        self.assertEqual(
            issue_keys(book),
            {("Times", "D3", "chronology"), ("Times", "A4", "unknown_stop")},
        )
        book["Times"][2][3] = "08:42"
        book["Times"][3][0] = "003"
        self.assertEqual(engine.validate(book), [])
        self.assertTrue(engine.build_zip(book).startswith(b"PK"))


@unittest.skipUnless(P2_ENGINE, "P2 engine contract markers are not available")
class P2AcceptanceCase(unittest.TestCase):
    def setUp(self):
        self.book = parsed_network()

    def assertValid(self, book):
        issues = engine.validate(book)
        self.assertEqual(issues, [])

    def assertBlocking(self, book, sheet, cell, code):
        keys = issue_keys(book)
        self.assertIn((sheet, cell, code), keys)
        with self.assertRaises(ValueError):
            engine.build_zip(book)

    def assertWarning(self, book, sheet, cell, code):
        keys = warning_keys(book)
        self.assertIn((sheet, cell, code), keys)


class P2SampleTests(P2AcceptanceCase):
    def test_contract_markers_sheet_order_and_excel_dates(self):
        self.assertEqual(tuple(engine.REQUIRED_SHEETS), REQUIRED_SHEETS)
        self.assertEqual(tuple(engine.OPTIONAL_SHEETS), OPTIONAL_SHEETS)
        self.assertEqual(list(self.book), list(REQUIRED_SHEETS + OPTIONAL_SHEETS))
        self.assertEqual(self.book["Service dates"][1], ["WKD", "20270106", "2"])
        self.assertEqual(self.book["Calendar"][1][8:10], ["20270104", "20270131"])
        self.assertEqual(self.book["Stops"][1][0], "001")
        self.assertTrue(all(value != "" for row in self.book["Times"][1:] for value in row[2:]))

    def test_sample_has_no_blocking_errors(self):
        self.assertValid(self.book)

    def test_zip_order_routes_calendar_and_exception_rows(self):
        with ZipFile(BytesIO(engine.build_zip(self.book))) as archive:
            self.assertEqual(
                archive.namelist(),
                [
                    "agency.txt", "stops.txt", "routes.txt", "calendar.txt",
                    "calendar_dates.txt", "trips.txt", "stop_times.txt",
                ],
            )
            routes = csv_rows(archive, "routes.txt")
            self.assertEqual(
                [(row["route_id"], row["agency_id"], row["route_short_name"], row["route_type"]) for row in routes],
                [("R07", "AG01", "07", "3"), ("R22", "AG01", "22", "3")],
            )
            calendar = csv_rows(archive, "calendar.txt")
            self.assertEqual([row["service_id"] for row in calendar], ["WKD", "SAT"])
            self.assertEqual(
                [calendar[0][day] for day in ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")],
                ["1", "1", "1", "1", "1", "0", "0"],
            )
            self.assertEqual((calendar[0]["start_date"], calendar[0]["end_date"]), ("20270104", "20270131"))
            dates = csv_rows(archive, "calendar_dates.txt")
            self.assertEqual(
                [(row["service_id"], row["date"], row["exception_type"]) for row in dates],
                [("WKD", "20270106", "2"), ("WKD", "20270109", "1"), ("SAT", "20270109", "1")],
            )

    def test_trip_mapping_uses_trip_name_not_mapping_row_order(self):
        with ZipFile(BytesIO(engine.build_zip(self.book))) as archive:
            trips = csv_rows(archive, "trips.txt")
        self.assertEqual(
            [(row["route_id"], row["service_id"], row["trip_id"]) for row in trips],
            [
                ("R07", "WKD", "trip_01"),
                ("R22", "WKD", "trip_02"),
                ("R07", "WKD", "trip_03"),
                ("R22", "SAT", "trip_04"),
            ],
        )

    def test_skipped_stops_loops_sequences_and_overnight_times(self):
        expected_stops = {
            "trip_01": ["001", "002", "003", "002", "001"],
            "trip_02": ["001", "003", "004", "002"],
            "trip_03": ["001", "002", "003", "004", "001", "006"],
            "trip_04": ["002", "003", "002", "001", "006"],
        }
        with ZipFile(BytesIO(engine.build_zip(self.book))) as archive:
            records = csv_rows(archive, "stop_times.txt")
        self.assertEqual(len(records), 20)
        for trip_id, stop_ids in expected_stops.items():
            with self.subTest(trip=trip_id):
                rows = [row for row in records if row["trip_id"] == trip_id]
                self.assertEqual([row["stop_id"] for row in rows], stop_ids)
                self.assertEqual([row["stop_sequence"] for row in rows], [str(i) for i in range(1, len(rows) + 1)])
                self.assertTrue(all(row["arrival_time"] == row["departure_time"] for row in rows))
                self.assertTrue(all(row["arrival_time"] != "-" for row in rows))
        overnight = [row["arrival_time"] for row in records if row["trip_id"] == "trip_03"]
        self.assertEqual(overnight, ["23:50:00", "24:02:00", "24:10:00", "24:18:00", "24:26:00", "24:34:00"])

    def test_calendar_dates_is_omitted_when_service_dates_is_header_only(self):
        book = deepcopy(self.book)
        book["Service dates"] = book["Service dates"][:1]
        self.assertValid(book)
        with ZipFile(BytesIO(engine.build_zip(book))) as archive:
            self.assertEqual(
                archive.namelist(),
                ["agency.txt", "stops.txt", "routes.txt", "calendar.txt", "trips.txt", "stop_times.txt"],
            )

    def test_calendar_is_omitted_without_calendar_sheet(self):
        book = deepcopy(self.book)
        del book["Calendar"]
        for row in book["Service dates"][1:]:
            row[2] = "1"
        self.assertValid(book)
        with ZipFile(BytesIO(engine.build_zip(book))) as archive:
            self.assertNotIn("calendar.txt", archive.namelist())
            self.assertIn("calendar_dates.txt", archive.namelist())

    def test_missing_exception_column_means_all_dates_are_added(self):
        book = deepcopy(self.book)
        book["Service dates"] = [row[:2] for row in book["Service dates"]]
        self.assertValid(book)
        with ZipFile(BytesIO(engine.build_zip(book))) as archive:
            dates = csv_rows(archive, "calendar_dates.txt")
        self.assertEqual(len(dates), 3)
        self.assertEqual({row["exception_type"] for row in dates}, {"1"})

    def test_native_excel_times_and_elapsed_times_round_trip(self):
        def changes(workbook):
            sheet = workbook["Times"]
            sheet["E2"] = time(23, 50)
            sheet["E3"] = timedelta(days=1, minutes=2)
            sheet["E4"] = timedelta(days=1, minutes=10, seconds=5)

        book = engine.parse_xlsx(workbook_bytes(self.book, changes))
        self.assertEqual([book["Times"][row][4] for row in (1, 2, 3)], ["23:50:00", "24:02:00", "24:10:05"])
        self.assertValid(book)
        with ZipFile(BytesIO(engine.build_zip(book))) as archive:
            records = csv_rows(archive, "stop_times.txt")
        overnight = [row["arrival_time"] for row in records if row["trip_id"] == "trip_03"]
        self.assertEqual(overnight[:3], ["23:50:00", "24:02:00", "24:10:05"])

    def test_build_is_deterministic(self):
        self.assertEqual(engine.build_zip(self.book), engine.build_zip(deepcopy(self.book)))


class P2BlockingValidationTests(P2AcceptanceCase):
    def test_duplicate_route(self):
        book = deepcopy(self.book)
        book["Routes"].append(["R07", "07", "3"])
        self.assertBlocking(book, "Routes", "A4", "duplicate_route")

    def test_exception_type_is_required_and_limited_to_one_or_two(self):
        cases = [("", "required"), ("3", "exception_type"), ("yes", "exception_type")]
        for value, code in cases:
            with self.subTest(value=value):
                book = deepcopy(self.book)
                book["Service dates"][1][2] = value
                self.assertBlocking(book, "Service dates", "C2", code)

    def test_removed_date_requires_a_calendar_row_for_that_service(self):
        book = deepcopy(self.book)
        del book["Calendar"][1]
        self.assertBlocking(book, "Service dates", "C2", "removed_date")

    def test_trip_reference_errors(self):
        cases = [
            ("unknown_trip", 0, "Trip 99", "A2"),
            ("duplicate_trip", 0, "Trip 03", "A3"),
            ("unknown_route", 1, "R99", "B2"),
            ("unknown_service", 2, "NONE", "C2"),
        ]
        for code, column, value, cell in cases:
            with self.subTest(code=code):
                book = deepcopy(self.book)
                row = 2 if code == "duplicate_trip" else 1
                book["Trips"][row][column] = value
                self.assertBlocking(book, "Trips", cell, code)

    def test_missing_trip_mapping_is_blocked_in_column_a(self):
        book = deepcopy(self.book)
        del book["Trips"][1]
        issues = engine.validate(book)
        self.assertTrue(any(item["code"] == "missing_trip" and item["cell"].startswith("A") for item in issues), issues)
        with self.assertRaises(ValueError):
            engine.build_zip(book)

    def test_duplicate_calendar_service(self):
        book = deepcopy(self.book)
        book["Calendar"].append(deepcopy(book["Calendar"][1]))
        self.assertBlocking(book, "Calendar", "A4", "duplicate_service")

    def test_every_weekday_flag_is_validated(self):
        for column in range(2, 9):
            with self.subTest(column=get_column_letter(column)):
                book = deepcopy(self.book)
                book["Calendar"][1][column - 1] = "2"
                self.assertBlocking(book, "Calendar", f"{get_column_letter(column)}2", "weekday")

    def test_calendar_dates_and_inclusive_date_range(self):
        cases = [
            (8, "20270230", "I2", "date"),
            (9, "not-a-date", "J2", "date"),
            (9, "20270103", "J2", "date_range"),
        ]
        for column, value, cell, code in cases:
            with self.subTest(cell=cell, code=code):
                book = deepcopy(self.book)
                book["Calendar"][1][column] = value
                self.assertBlocking(book, "Calendar", cell, code)

    def test_calendar_service_needs_at_least_one_service_day(self):
        book = deepcopy(self.book)
        book["Calendar"][1][1:8] = ["0"] * 7
        book["Service dates"] = [book["Service dates"][0], book["Service dates"][3]]
        self.assertBlocking(book, "Calendar", "A2", "no_service_days")

    def test_trip_needs_at_least_two_served_rows(self):
        for served_rows in (0, 1):
            with self.subTest(served_rows=served_rows):
                book = deepcopy(self.book)
                for row in book["Times"][1:]:
                    row[2] = "-"
                for row in book["Times"][1:served_rows + 1]:
                    row[2] = "08:00"
                self.assertBlocking(book, "Times", "C1", "trip_stops")

    def test_blank_time_is_still_an_error_not_a_skip(self):
        book = deepcopy(self.book)
        book["Times"][1][2] = ""
        self.assertBlocking(book, "Times", "C2", "required")

    def test_multiple_routes_require_trips_sheet(self):
        book = deepcopy(self.book)
        del book["Trips"]
        self.assertTrue(engine.validate(book))
        with self.assertRaises(ValueError):
            engine.build_zip(book)


class P2WarningTests(P2AcceptanceCase):
    def test_sample_warnings_are_present_and_nonblocking(self):
        self.assertWarning(self.book, "Service dates", "B4", "redundant_date")
        self.assertWarning(self.book, "Times", "A8", "unserved_row")
        self.assertValid(self.book)
        self.assertTrue(engine.build_zip(self.book).startswith(b"PK"))

    def test_consecutive_repeated_stop_warning(self):
        book = deepcopy(self.book)
        book["Times"][5][0:2] = ["004", "Delta"]
        self.assertValid(book)
        self.assertWarning(book, "Times", "D6", "repeated_stop")
        self.assertTrue(engine.build_zip(book).startswith(b"PK"))

    def test_unused_route_warning(self):
        book = deepcopy(self.book)
        book["Routes"].append(["R99", "99", "3"])
        self.assertValid(book)
        self.assertWarning(book, "Routes", "A4", "unused_route")
        self.assertTrue(engine.build_zip(book).startswith(b"PK"))

    def test_unused_calendar_service_warning(self):
        book = deepcopy(self.book)
        book["Calendar"].append(["OFF", "1", "0", "0", "0", "0", "0", "0", "20270104", "20270131"])
        self.assertValid(book)
        self.assertWarning(book, "Calendar", "A4", "unused_service")

    def test_unused_service_dates_warning(self):
        book = deepcopy(self.book)
        book["Service dates"].append(["OFF", "20270110", "1"])
        self.assertValid(book)
        self.assertWarning(book, "Service dates", "A5", "unused_service")

    def test_past_date_warning_covers_calendar_end_date(self):
        book = deepcopy(self.book)
        book["Calendar"][1][8] = "20200101"
        book["Calendar"][1][9] = "20200101"
        self.assertWarning(book, "Calendar", "J2", "past_date")


if __name__ == "__main__":
    unittest.main()
