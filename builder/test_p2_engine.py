"""Several routes and services, weekly calendars, skipped stops and loops. Synthetic data only."""

import csv
import hashlib
import unittest
from copy import deepcopy
from datetime import date, time
from io import BytesIO, StringIO
from pathlib import Path
from zipfile import ZipFile

from openpyxl import Workbook

if __package__:
    from . import engine
else:
    import engine

BUILDER = Path(__file__).resolve().parent
CALENDAR_HEADER = ["service_id", "monday", "tuesday", "wednesday", "thursday", "friday",
                   "saturday", "sunday", "start_date", "end_date"]
# SHA-256 of the ZIPs that commit 2cd1594 exports for the two samples (Demo with its two fixes).
LEGACY_SHA256 = {
    "Demo": "83960ff6c8dcc5754e6b058d08283355af720851896718d68cc0f8f63e5d69e4",
    "Example": "fb6538df6a2e5ceb233d6f25a5624545bccfecb90a2a82befda2a48a34d57755",
}


def network():
    """Two routes and two services; trip 1 is a loop, trip 2 skips a stop. 2099-01-05 is a Monday."""
    return {
        "Agency": [["agency_id", "agency_name", "agency_url", "agency_timezone"],
                   ["A1", "Synthetic Transit", "https://example.com", "Europe/Warsaw"]],
        "Stops": [["stop_id", "stop_name", "stop_lat", "stop_lon"],
                  ["001", "West", "52.01", "21.01"], ["002", "Central", "52.02", "21.02"],
                  ["003", "Museum", "52.03", "21.03"]],
        "Routes": [["route_id", "route_short_name", "route_type"], ["07", "7", "3"], ["08", "8", "3"]],
        "Service dates": [["service_id", "date", "exception_type"],
                          ["WEEK", "20990106", "2"],      # Tuesday holiday removed
                          ["WEEK", "20990110", "1"],      # Saturday added
                          ["SPECIAL", "20990111", "1"]],  # Dates only, no Calendar row
        "Times": [["Stop ID", "Stop", "Trip 01", "Trip 02", "Trip 03"],
                  ["001", "West", "08:00", "09:00", "23:50"],
                  ["002", "Central", "08:10", "-", "24:00"],
                  ["003", "Museum", "08:20", "09:20", "24:10"],
                  ["001", "West", "08:30", "-", "-"]],
        "Trips": [["Trip", "route_id", "service_id"],
                  ["Trip 03", "08", "SPECIAL"], ["Trip 01", "07", "WEEK"], ["Trip 02", "08", "WEEK"]],
        "Calendar": [list(CALENDAR_HEADER),
                     ["WEEK", "1", "1", "1", "1", "1", "0", "0", "20990105", "20990116"]],
    }


def legacy():
    book = network()
    del book["Trips"], book["Calendar"]
    book["Routes"].pop()
    book["Times"].pop()
    book["Times"][2][3] = "09:10"
    book["Service dates"] = [["service_id", "date"], ["WEEK", "20990105"], ["WEEK", "20990106"]]
    return book


def to_xlsx(book):
    workbook = Workbook()
    workbook.remove(workbook.active)
    for name, rows in book.items():
        sheet = workbook.create_sheet(name)
        for row in rows:
            sheet.append(row)
    out = BytesIO()
    workbook.save(out)
    return out.getvalue()


def read_zip(data):
    with ZipFile(BytesIO(data)) as archive:
        return {name: list(csv.DictReader(StringIO(archive.read(name).decode("utf-8"))))
                for name in archive.namelist()}


def codes(book):
    return [(d["sheet"], d["cell"], d["code"]) for d in engine.validate(book)]


def warning_codes(book):
    return [(d["sheet"], d["cell"], d["code"]) for d in engine.plausibility_warnings(book)]


class LegacyTests(unittest.TestCase):
    def test_sample_zips_are_byte_identical_to_the_five_sheet_release(self):
        for name, expected in LEGACY_SHA256.items():
            with self.subTest(name):
                book = engine.parse_xlsx((BUILDER / f"{name}.xlsx").read_bytes())
                self.assertEqual(list(book), list(engine.REQUIRED_SHEETS))
                if name == "Demo":
                    self.assertCountEqual(codes(book), [("Times", "D3", "chronology"), ("Times", "A4", "unknown_stop")])
                    book["Times"][2][3] = "08:42"
                    book["Times"][3][0] = "003"
                self.assertEqual(hashlib.sha256(engine.build_zip(book)).hexdigest(), expected)

    def test_without_trips_the_old_limits_stay(self):
        self.assertEqual(codes(legacy()), [])
        for change, expected in (
            (lambda b: b["Routes"].append(["08", "8", "3"]), ("Routes", "A3", "row_count")),
            (lambda b: b["Service dates"].append(["OTHER", "20990107"]), ("Service dates", "A4", "service_id")),
            (lambda b: b["Times"].append(["001", "West", "10:00", "10:00", "25:00"]), ("Times", "A5", "duplicate_stop")),
            (lambda b: b["Times"][2].__setitem__(3, ""), ("Times", "D3", "required")),
            (lambda b: b["Times"].pop(), ("Times", "A4", "missing_stop")),
            (lambda b: b["Service dates"][0].append("type"), ("Service dates", "C1", "extra_column")),
        ):
            with self.subTest(expected):
                book = legacy()
                change(book)
                self.assertEqual(codes(book), [expected])

    def test_calendar_and_skips_work_without_trips(self):
        book = legacy()
        book["Service dates"] = [["service_id", "date"]]
        book["Calendar"] = network()["Calendar"]
        book["Times"][2][2] = "-"
        self.assertEqual(codes(book), [])
        feed = read_zip(engine.build_zip(book))
        self.assertNotIn("calendar_dates.txt", feed)
        self.assertEqual({(t["route_id"], t["service_id"]) for t in feed["trips.txt"]}, {("07", "WEEK")})
        book["Service dates"].append(["OTHER", "20990105"])
        self.assertEqual(codes(book), [("Service dates", "A2", "service_id")])


class ExportTests(unittest.TestCase):
    def test_network_export(self):
        book = network()
        before = deepcopy(book)
        self.assertEqual(codes(book), [])
        self.assertEqual(warning_codes(book), [])
        data = engine.build_zip(book)
        self.assertEqual(book, before)
        feed = read_zip(data)
        self.assertEqual(list(feed), ["agency.txt", "stops.txt", "routes.txt", "calendar.txt",
                                      "calendar_dates.txt", "trips.txt", "stop_times.txt"])
        self.assertEqual([(r["route_id"], r["agency_id"], r["route_short_name"]) for r in feed["routes.txt"]],
                         [("07", "A1", "7"), ("08", "A1", "8")])
        self.assertEqual([list(r.values()) for r in feed["calendar.txt"]], book["Calendar"][1:])
        self.assertEqual(list(feed["calendar.txt"][0]), CALENDAR_HEADER)
        self.assertEqual([tuple(r.values()) for r in feed["calendar_dates.txt"]],
                         [("WEEK", "20990106", "2"), ("WEEK", "20990110", "1"), ("SPECIAL", "20990111", "1")])
        self.assertEqual([tuple(r.values()) for r in feed["trips.txt"]],
                         [("07", "WEEK", "trip_01"), ("08", "WEEK", "trip_02"), ("08", "SPECIAL", "trip_03")])
        self.assertEqual(
            [(r["trip_id"], r["stop_id"], r["stop_sequence"], r["departure_time"]) for r in feed["stop_times.txt"]],
            [("trip_01", "001", "1", "08:00:00"), ("trip_01", "002", "2", "08:10:00"),
             ("trip_01", "003", "3", "08:20:00"), ("trip_01", "001", "4", "08:30:00"),
             ("trip_02", "001", "1", "09:00:00"), ("trip_02", "003", "2", "09:20:00"),
             ("trip_03", "001", "1", "23:50:00"), ("trip_03", "002", "2", "24:00:00"),
             ("trip_03", "003", "3", "24:10:00")])

    def test_export_is_deterministic_and_survives_an_xlsx_round_trip(self):
        book = network()
        data = engine.build_zip(book)
        self.assertEqual(engine.parse_xlsx(to_xlsx(book)), book)
        self.assertEqual(engine.build_zip(engine.parse_xlsx(to_xlsx(book))), data)
        reordered = {name: book[name] for name in reversed(book)}  # JSON objects may lose sheet order.
        reordered["Trips"] = [book["Trips"][0], *reversed(book["Trips"][1:])]
        self.assertEqual(engine.build_zip(reordered), data)


class ParseTests(unittest.TestCase):
    def test_native_excel_values(self):
        book = network()
        book["Calendar"][1] = ["WEEK", 1, 1, 1, 1, 1, 0, 0, date(2099, 1, 5), 20990116]
        book["Service dates"][1][1:] = [date(2099, 1, 6), 2]
        book["Times"][1][2] = time(8)
        parsed = engine.parse_xlsx(to_xlsx(book))
        self.assertEqual(parsed["Calendar"], network()["Calendar"])
        self.assertEqual(parsed["Service dates"], network()["Service dates"])
        self.assertEqual(engine.build_zip(parsed), engine.build_zip(network()))

    def test_zero_padded_ids_in_the_optional_sheets(self):
        workbook = Workbook()
        cell = workbook.active["A2"]
        cell.value, cell.number_format = 7, "00"
        self.assertEqual(engine._native_text(cell, "Trips", 2, 2), "07")
        self.assertEqual(engine._native_text(cell, "Calendar", 2, 1), "07")

    def test_sheet_names_and_order(self):
        full = network()
        for dropped in ((), ("Trips",), ("Calendar",), ("Trips", "Calendar")):
            with self.subTest(dropped=dropped):
                book = {name: rows for name, rows in full.items() if name not in dropped}
                self.assertEqual(list(engine.parse_xlsx(to_xlsx(book))), list(book))
        required = list(engine.REQUIRED_SHEETS)
        for order in ([*required, "Calendar", "Trips"], ["Trips", *required], [*required, "Extra"], required[:-1]):
            names = {name: full.get(name, [["x"]]) for name in order}
            with self.subTest(order=order), self.assertRaisesRegex(ValueError, "five worksheets in order"):
                engine.parse_xlsx(to_xlsx(names))


class DiagnosticTests(unittest.TestCase):
    def check(self, change, *expected):
        book = network()
        change(book)
        self.assertCountEqual(codes(book), expected)
        if expected:
            with self.assertRaises(ValueError):
                engine.build_zip(book)
        return engine.validate(book)

    def test_single_cell_errors(self):
        for sheet, cell, value, code in (
            ("Trips", "B2", "99", "unknown_route"),
            ("Trips", "C2", "NONE", "unknown_service"),
            ("Trips", "B2", "", "required"),
            ("Service dates", "C2", "3", "exception_type"),
            ("Service dates", "C2", "", "required"),
            ("Service dates", "C4", "2", "removed_date"),
            ("Service dates", "B2", "20990230", "date"),
            ("Calendar", "B2", "yes", "weekday"),
            ("Calendar", "H2", "", "required"),
            ("Calendar", "I2", "20990230", "date"),
            ("Calendar", "J2", "20990104", "date_range"),
            ("Calendar", "D1", "wed", "header"),
            ("Trips", "A1", "trip", "header"),
            ("Times", "C3", "", "required"),
        ):
            with self.subTest(sheet=sheet, cell=cell, value=value):
                self.check(lambda b: b[sheet][int(cell[1:]) - 1].__setitem__(ord(cell[0]) - 65, value),
                           (sheet, cell, code))

    def test_every_trip_needs_exactly_one_assignment(self):
        self.check(lambda b: b["Trips"].pop(), ("Trips", "A4", "missing_trip"))
        self.check(lambda b: b["Trips"].append(["Trip 01", "07", "WEEK"]), ("Trips", "A5", "duplicate_trip"))
        self.check(lambda b: b["Trips"].append(["Trip 04", "07", "WEEK"]), ("Trips", "A5", "unknown_trip"))
        self.check(lambda b: b.__setitem__("Trips", b["Trips"][:1]), ("Trips", "A2", "missing_trip"))

    def test_duplicate_route(self):
        self.check(lambda b: b["Routes"].append(["07", "7A", "3"]), ("Routes", "A4", "duplicate_route"))

    def test_calendar_rows(self):
        self.check(lambda b: b["Calendar"].append(list(b["Calendar"][1])), ("Calendar", "A3", "duplicate_service"))
        self.check(lambda b: b["Calendar"].pop(), ("Calendar", "A2", "row_count"), ("Service dates", "C2", "removed_date"))
        self.check(lambda b: b["Service dates"].append(["WEEK", "20990106", "1"]),
                   ("Service dates", "B5", "duplicate_date"))

    def test_a_service_must_run_at_least_once(self):
        def one_monday(book):
            book["Calendar"][1] = ["WEEK", "1", "0", "0", "0", "0", "0", "0", "20990105", "20990111"]
            book["Service dates"][1:3] = [["WEEK", "20990105", "2"]]

        def removed_and_added(book):
            one_monday(book)
            book["Service dates"].append(["WEEK", "20990107", "1"])

        def bad_date(book):
            one_monday(book)
            book["Service dates"].append(["WEEK", "2099017", "1"])

        self.check(one_monday, ("Calendar", "A2", "no_service_days"))
        self.check(removed_and_added)
        self.check(bad_date, ("Service dates", "B4", "date"))

    def test_day_count_matches_a_day_by_day_count(self):
        start = date(2099, 1, 1)
        for length in range(1, 23):
            for weekdays in ((True,) * 5 + (False,) * 2, (False,) * 6 + (True,), (False,) * 7):
                calendar = weekdays, start, date.fromordinal(start.toordinal() + length - 1)
                days = (date.fromordinal(start.toordinal() + i) for i in range(-3, length + 3))
                self.assertEqual(engine._day_count(calendar), sum(engine._runs(calendar, day) for day in days))

    def test_skips(self):
        self.check(lambda b: b["Times"][1].__setitem__(3, "-"), ("Times", "D1", "trip_stops"))
        issue, = self.check(lambda b: b["Times"][2].__setitem__(3, "\u2013"), ("Times", "D3", "time"))
        self.assertEqual(issue["suggestion"], "-")

    def test_chronology_looks_past_skipped_stops(self):
        def change(book):
            book["Times"] = [["Stop ID", "Stop", "Trip 01", "Trip 02", "Trip 03"],
                             ["001", "West", "08:00", "09:00", "23:50"],
                             ["002", "Central", "-", "09:10", "24:00"],
                             ["003", "Museum", "07:50", "09:20", "24:10"],
                             ["002", "Central", "-", "09:30", "24:20"],
                             ["001", "West", "08:30", "09:40", "24:30"]]
        issue, = self.check(change, ("Times", "C4", "chronology"))
        self.assertIn("C2", issue["message"])
        self.assertEqual(issue["suggestion"], "08:15")

    def test_only_known_id_is_suggested(self):
        def change(book):
            book["Routes"].pop()
            for row in book["Trips"][1:]:
                row[1] = "07"
            book["Trips"][1][1] = "7"
        issue, = self.check(change, ("Trips", "B2", "unknown_route"))
        self.assertEqual(issue["suggestion"], "07")

    def test_empty_or_malformed_optional_sheets_do_not_crash(self):
        for sheet in engine.OPTIONAL_SHEETS:
            for rows in ([], [[]], None, [None], [[None]], [["x"] * 131]):
                with self.subTest(sheet=sheet, rows=str(rows)[:20]):
                    book = network()
                    book[sheet] = rows
                    self.assertTrue(engine.validate(book))
                    engine.plausibility_warnings(book)


class WarningTests(unittest.TestCase):
    def check(self, change, *expected):
        book = network()
        change(book)
        self.assertEqual(codes(book), [])
        self.assertCountEqual(warning_codes(book), expected)
        engine.build_zip(book)

    def test_redundant_dates(self):
        self.check(lambda b: b["Service dates"].extend([["WEEK", "20990107", "1"], ["WEEK", "20990111", "2"]]),
                   ("Service dates", "B5", "redundant_date"), ("Service dates", "B6", "redundant_date"))

    def test_unused_route_and_services(self):
        def change(book):
            book["Routes"].append(["09", "9", "3"])
            book["Calendar"].append(["IDLE", *book["Calendar"][1][1:]])
            book["Service dates"].append(["IDLE2", "20990105", "1"])
        self.check(change, ("Routes", "A4", "unused_route"), ("Calendar", "A3", "unused_service"),
                   ("Service dates", "A5", "unused_service"))

    def test_unserved_row_and_repeated_stop(self):
        self.check(lambda b: b["Times"].append(["002", "Central", "-", "-", "-"]), ("Times", "A6", "unserved_row"))
        self.check(lambda b: b["Times"].append(["001", "West", "08:40", "-", "-"]), ("Times", "C6", "repeated_stop"))

    def test_identical_times_ignores_skipped_stops(self):
        self.check(lambda b: b["Times"][3].__setitem__(3, "9:00:00"), ("Times", "D1", "identical_times"))

    def test_past_dates(self):
        def change(book):
            book["Calendar"][1][8:] = ["20200106", "20200117"]
            book["Service dates"][1][1] = "20200107"  # Removed dates do not warn.
        self.check(change, ("Calendar", "J2", "past_date"))


if __name__ == "__main__":
    unittest.main()
