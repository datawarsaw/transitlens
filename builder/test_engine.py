"""Engine contract tests with synthetic in-memory Excel workbooks."""

import csv
import unittest
from copy import deepcopy
from datetime import date, time, timedelta
from io import BytesIO, StringIO
from unittest.mock import patch
from zipfile import ZIP_DEFLATED, ZipFile

from openpyxl import Workbook

if __package__:
    from . import engine
else:
    import engine


def workbook_bytes(*, broken=False, numeric_ids=False, midnight=False, change=None):
    workbook = Workbook()
    agency = workbook.active
    agency.title = "Agency"
    agency.append(["agency_id", "agency_name", "agency_url", "agency_timezone"])
    agency.append(["0001", 'Łódź, "Miejska"', "https://example.org/", "Europe/Warsaw"])
    stops = workbook.create_sheet("Stops")
    stops.append(["stop_id", "stop_name", "stop_lat", "stop_lon"])
    for idx, name in enumerate(("West", "Central", "Museum"), 1):
        stops.append([idx if numeric_ids else f"{idx:03d}", name, 52 + idx / 100, 21.0])
        if numeric_ids:
            stops.cell(idx + 1, 1).number_format = "000"
    routes = workbook.create_sheet("Routes")
    routes.append(["route_id", "route_short_name", "route_type"])
    routes.append([7 if numeric_ids else "07", "07", 3])
    if numeric_ids:
        routes["A2"].number_format = "00"
    service = workbook.create_sheet("Service dates")
    service.append(["service_id", "date"])
    service.append(["20270108", 20270108])
    service.append(["20270108", date(2027, 1, 9)])
    times = workbook.create_sheet("Times")
    times.append(["Stop ID", "Stop", "Trip 01", "Trip 02"])
    times.append(["001", "West", time(8), "08:30"])
    times.append(["002", "Central", "08:12", "08:27" if broken else "08:42"])
    times.append(["999" if broken else "003", "Museum", "08:24", "08:54"])
    if midnight:
        times["C2"], times["C3"], times["C4"] = time(23, 58), "24:02", timedelta(days=1, minutes=7, seconds=5)
    if change:
        change(workbook)
    result = BytesIO()
    workbook.save(result)
    workbook.close()
    return result.getvalue()


def csv_rows(archive, filename):
    return list(csv.DictReader(StringIO(archive.read(filename).decode("utf-8"), newline="")))


class EngineTests(unittest.TestCase):
    def test_demo_has_only_two_errors_and_explicit_fixes_build(self):
        book = engine.parse_xlsx(workbook_bytes(broken=True))
        before = deepcopy(book)
        diagnostics = engine.validate(book)
        self.assertCountEqual(
            [(d["sheet"], d["cell"], d["code"], d["suggestion"]) for d in diagnostics],
            [("Times", "D3", "chronology", "08:42"), ("Times", "A4", "unknown_stop", "003")],
        )
        self.assertTrue(all(d["message"] for d in diagnostics))
        with self.assertRaisesRegex(ValueError, r"Times![AD][34].*2 error"):
            engine.build_zip(book)
        self.assertEqual(book, before)
        book["Times"][2][3] = "08:42"
        self.assertEqual([d["cell"] for d in engine.validate(book)], ["A4"])
        book["Times"][3][0] = "003"
        self.assertEqual(engine.validate(book), [])
        self.assertTrue(engine.build_zip(book).startswith(b"PK"))

    def test_deterministic_utf8_csv_and_referential_integrity(self):
        book = engine.parse_xlsx(workbook_bytes(numeric_ids=True))
        self.assertEqual(list(book), ["Agency", "Stops", "Routes", "Service dates", "Times"])
        self.assertEqual(book["Times"][0], ["Stop ID", "Stop", "Trip 01", "Trip 02"])
        self.assertEqual([row[0] for row in book["Stops"][1:]], ["001", "002", "003"])
        self.assertEqual(book["Routes"][1][0], "07")
        self.assertEqual(book["Service dates"][2][1], "20270109")
        first = engine.build_zip(book)
        self.assertEqual(first, engine.build_zip(deepcopy(book)))
        with ZipFile(BytesIO(first)) as archive:
            self.assertEqual(archive.namelist(), ["agency.txt", "stops.txt", "routes.txt", "calendar_dates.txt", "trips.txt", "stop_times.txt"])
            self.assertIsNone(archive.testzip())
            self.assertIn('"Łódź, ""Miejska"""'.encode("utf-8"), archive.read("agency.txt"))
            agency, = csv_rows(archive, "agency.txt")
            self.assertEqual(agency["agency_name"], 'Łódź, "Miejska"')
            self.assertEqual(agency["agency_id"], "0001")
            route, = csv_rows(archive, "routes.txt")
            self.assertEqual((route["route_id"], route["agency_id"], route["route_type"]), ("07", "0001", "3"))
            calendar = csv_rows(archive, "calendar_dates.txt")
            self.assertEqual([(r["service_id"], r["date"], r["exception_type"]) for r in calendar],
                             [("20270108", "20270108", "1"), ("20270108", "20270109", "1")])
            trips = csv_rows(archive, "trips.txt")
            self.assertEqual([(r["route_id"], r["service_id"]) for r in trips], [("07", "20270108")] * 2)
            stop_times = csv_rows(archive, "stop_times.txt")
            self.assertEqual(len(stop_times), 6)
            for trip in trips:
                records = [r for r in stop_times if r["trip_id"] == trip["trip_id"]]
                self.assertEqual([r["stop_id"] for r in records], ["001", "002", "003"])
                self.assertEqual([r["stop_sequence"] for r in records], ["1", "2", "3"])
                self.assertTrue(all(r["arrival_time"] == r["departure_time"] for r in records))

    def test_midnight_and_excel_elapsed_times(self):
        book = engine.parse_xlsx(workbook_bytes(midnight=True))
        self.assertEqual([row[2] for row in book["Times"][1:]], ["23:58:00", "24:02", "24:07:05"])
        with ZipFile(BytesIO(engine.build_zip(book))) as archive:
            exported = csv_rows(archive, "stop_times.txt")
            self.assertEqual([r["arrival_time"] for r in exported[:3]], ["23:58:00", "24:02:00", "24:07:05"])
        book["Times"][2][2] = "00:02"
        self.assertEqual([(d["cell"], d["code"]) for d in engine.validate(book)], [("C3", "chronology")])

    def test_bad_or_non_excel_zips_raise_value_error(self):
        other_zip = BytesIO()
        with ZipFile(other_zip, "w") as archive:
            archive.writestr("note.txt", "not a workbook")
        valid = workbook_bytes()
        for data in (b"", b"not a zip", b"PK\x03\x04", valid[:-16], other_zip.getvalue()):
            with self.subTest(size=len(data)), self.assertRaises(ValueError):
                engine.parse_xlsx(data)

    def test_upload_and_expanded_limits(self):
        data = workbook_bytes()
        with patch.object(engine, "_MAX_UPLOAD", len(data) - 1):
            with self.assertRaisesRegex(ValueError, "upload limit"):
                engine.parse_xlsx(data)
        synthetic = BytesIO()
        with ZipFile(synthetic, "w", compression=ZIP_DEFLATED) as archive:
            archive.writestr("[Content_Types].xml", b" " * 8192)
        with patch.object(engine, "_MAX_UNCOMPRESSED", 4096):
            with self.assertRaisesRegex(ValueError, "expands beyond"):
                engine.parse_xlsx(synthetic.getvalue())

    def test_sparse_limits_and_literal_cells_only(self):
        with self.assertRaisesRegex(ValueError, "Worksheet rows"):
            engine.parse_xlsx(workbook_bytes(change=lambda w: setattr(w["Times"]["A10002"], "value", "x")))
        with self.assertRaisesRegex(ValueError, "Worksheet columns"):
            engine.parse_xlsx(workbook_bytes(change=lambda w: setattr(w["Times"]["XFD2"], "value", "x")))
        with self.assertRaisesRegex(ValueError, "Times!C2.*formulas"):
            engine.parse_xlsx(workbook_bytes(change=lambda w: setattr(w["Times"]["C2"], "value", "=1/3")))

    def test_structure_and_header_errors(self):
        with self.assertRaisesRegex(ValueError, "five worksheets in order"):
            engine.parse_xlsx(workbook_bytes(change=lambda w: w.move_sheet("Times", offset=-1)))
        book = engine.parse_xlsx(workbook_bytes(change=lambda w: setattr(w["Times"]["D1"], "value", "Trip 03")))
        d, = engine.validate(book)
        self.assertEqual((d["sheet"], d["cell"], d["code"], d["suggestion"]), ("Times", "D1", "header", "Trip 02"))

    def test_service_dates_must_be_real_unique_and_share_an_id(self):
        book = engine.parse_xlsx(workbook_bytes())
        book["Service dates"][2] = ["other", "20270229"]
        book["Service dates"].append(["20270108", "20270108"])
        self.assertCountEqual([(d["cell"], d["code"]) for d in engine.validate(book)],
                              [("A3", "service_id"), ("B3", "date"), ("B4", "duplicate_date")])

    def test_missing_stops_and_invalid_input_values(self):
        book = engine.parse_xlsx(workbook_bytes())
        book["Times"].pop()
        book["Routes"][1][2] = "2"
        book["Stops"][1][2] = "90.00000000000000000000000000000000001"
        book["Agency"][1][2] = "ftp://example.org"
        book["Times"][2][2] = "08:60"
        self.assertCountEqual([(d["sheet"], d["cell"], d["code"]) for d in engine.validate(book)],
                              [("Times", "A4", "missing_stop"), ("Routes", "C2", "route_type"),
                               ("Stops", "C2", "coordinate"), ("Agency", "C2", "url"), ("Times", "C3", "time")])


if __name__ == "__main__":
    unittest.main()
