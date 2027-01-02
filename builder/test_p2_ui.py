"""Multi-route networks through the server: summaries, downloads, reimport and legacy names."""

from __future__ import annotations

import copy
import json
import re
import unittest

from test_corrected_xlsx import BUILDER_DIR, ApiCase, builder_server, demo_fixed, engine, example
from test_server import _request


def network() -> dict[str, list[list[str]]]:
    """Two routes, three services, a skipped stop, a loop and an overnight trip."""
    return {
        "Agency": [["agency_id", "agency_name", "agency_url", "agency_timezone"],
                   ["A", "Synthetic Transit", "https://example.com", "Europe/Warsaw"]],
        "Stops": [["stop_id", "stop_name", "stop_lat", "stop_lon"],
                  ["001", "Alpha", "52.1", "21.1"], ["002", "Beta", "52.2", "21.2"], ["003", "Gamma", "52.3", "21.3"]],
        "Routes": [["route_id", "route_short_name", "route_type"], ["R1", "01", "3"], ["R2", "02", "3"]],
        "Service dates": [["service_id", "date", "exception_type"],
                          ["WKD", "20990106", "2"], ["EVENT", "20990214", "1"], ["EVENT", "20990110", "1"]],
        "Times": [["Stop ID", "Stop", "Trip 01", "Trip 02", "Trip 03"],
                  ["001", "Alpha", "08:00", "23:50", "10:00"],
                  ["002", "Beta", "-", "24:10", "10:10"],
                  ["003", "Gamma", "08:20", "24:20", "-"],
                  ["001", "Alpha", "08:40", "-", "10:30"]],
        "Trips": [["Trip", "route_id", "service_id"],
                  ["Trip 03", "R2", "EVENT"], ["Trip 01", "R1", "WKD"], ["Trip 02", "R1", "SAT"]],
        "Calendar": [["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
                      "start_date", "end_date"],
                     ["WKD", "1", "1", "1", "1", "1", "0", "0", "20990105", "20990131"],
                     ["SAT", "0", "0", "0", "0", "0", "1", "0", "20990105", "20990131"]],
    }


class NetworkTests(ApiCase):
    def test_summary_describes_every_route_and_service(self) -> None:
        status, data = self.post_json("/api/validate", {"workbook": network(), "filename": "net.xlsx"})
        self.assertEqual((status, data["issues"]), (200, []))
        summary = data["summary"]
        self.assertEqual((summary["mappedSheetCount"], summary["expectedSheetCount"]), (7, 7))
        self.assertEqual({r["id"]: r["tripCount"] for r in summary["routes"]}, {"R1": 2, "R2": 1})
        services = {s["id"]: s for s in summary["services"]}
        self.assertEqual({k: v["tripCount"] for k, v in services.items()}, {"WKD": 1, "SAT": 1, "EVENT": 1})
        self.assertEqual((services["WKD"]["addedDates"], services["WKD"]["removedDates"]), (0, 1))
        self.assertEqual((services["EVENT"]["addedDates"], services["EVENT"]["weekdays"]), (2, None))
        self.assertEqual(services["SAT"]["weekdays"], [False] * 5 + [True, False])
        # A removed date is not a service date; the added date extends the calendar period.
        self.assertEqual(summary["serviceDates"], ["20990110", "20990214"])
        self.assertEqual(summary["servicePeriod"], ["20990105", "20990214"])
        self.assertEqual((summary["stopTimeCount"], summary["skippedStopCount"]), (9, 3))
        # The summary must agree with the generated feed.
        rows = {f["name"]: f["rows"] for f in data["gtfsPreview"]["files"]}
        self.assertEqual(rows["stop_times.txt"], 9)
        self.assertEqual((rows["routes.txt"], rows["trips.txt"], rows["calendar.txt"], rows["calendar_dates.txt"]),
                         (2, 3, 2, 3))
        self.assertRegex(summary["zipFilename"], r"^transitlens-net-2-routes-[0-9a-f]{8}\.zip$")

    def test_edit_download_reimport_gives_byte_identical_zip(self) -> None:
        book = network()
        book["Times"][2][2] = "08:10"  # serve a skipped stop
        book["Calendar"][2][7] = "1"
        shuffled = {name: book[name] for name in reversed(book)}  # JSON key order must not matter
        status, headers, xlsx = self.post("/api/export-xlsx", {"workbook": shuffled, "filename": "net.xlsx"})
        self.assertEqual(status, 200, xlsx[:300])
        status, _, body = _request(self.port, "POST", "/api/parse", body=xlsx,
                                   headers={"X-Filename": headers["x-workbook-filename"]})
        parsed = json.loads(body)
        self.assertEqual((status, parsed["issues"]), (200, []))
        self.assertEqual(parsed["workbook"], book)
        self.assertEqual(parsed["sheetOrder"], list(book))
        first = self.post("/api/export", {"workbook": book, "filename": "net.xlsx"})
        second = self.post("/api/export", {"workbook": parsed["workbook"], "filename": parsed["filename"]})
        self.assertEqual(first[0], 200)
        self.assertEqual((first[1]["x-gtfs-filename"], first[2]), (second[1]["x-gtfs-filename"], second[2]))

    def test_each_optional_sheet_works_alone(self) -> None:
        trips_only = network()
        del trips_only["Calendar"]
        trips_only["Service dates"] = [["service_id", "date"], ["WKD", "20990106"], ["SAT", "20990110"], ["EVENT", "20990110"]]
        calendar_only = example()
        calendar_only["Calendar"] = [network()["Calendar"][0], ["20270108", *"1111100", "20990105", "20990131"]]
        for book, absent in ((trips_only, "calendar.txt"), (calendar_only, None)):
            status, data = self.post_json("/api/validate", {"workbook": book})
            self.assertEqual((status, data["issues"]), (200, []))
            self.assertEqual(data["summary"]["mappedSheetCount"], 6)
            self.assertNotIn(absent, [f["name"] for f in data["gtfsPreview"]["files"]])
            self.assertEqual(engine.parse_xlsx(builder_server.build_corrected_xlsx(book, engine)), book)

    def test_broken_network_is_summarized_and_can_still_be_saved(self) -> None:
        book = network()
        book["Trips"][1][1] = "NOPE"
        book["Trips"][2] = ["Trip 01"]
        book["Times"][1][2] = ""  # blank is an error, not a skipped stop
        status, data = self.post_json("/api/validate", {"workbook": book})
        self.assertEqual(status, 200)
        cells = {(i["sheet"], i["cell"]) for i in data["issues"]}
        self.assertLessEqual({("Trips", "B2"), ("Trips", "B3"), ("Trips", "C3"), ("Times", "C2")}, cells)
        self.assertEqual({r["id"]: r["tripCount"] for r in data["summary"]["routes"]}, {"R1": 1, "R2": 0})
        self.assertEqual(self.post("/api/export", {"workbook": book})[0], 422)
        self.assertEqual(self.post("/api/export-xlsx", {"workbook": book})[0], 200)

    def test_unknown_or_missing_sheets_are_refused(self) -> None:
        for change in (lambda b: b.update(Notes=[["x"]]), lambda b: b.pop("Stops")):
            book = network()
            change(book)
            status, data = self.post_json("/api/export-xlsx", {"workbook": book})
            self.assertEqual(status, 422)
            self.assertIn("Trips and Calendar", data["error"])

    def test_network_sample_loads_and_downloads(self) -> None:
        status, data = self.post_json("/api/load-sample", {"sample": "Network.xlsx"})
        self.assertEqual((status, data["issues"]), (200, []))
        self.assertGreater(data["summary"]["routeCount"], 1)
        self.assertGreater(data["summary"]["skippedStopCount"], 0)
        status, headers, body = _request(self.port, "GET", "/Network.xlsx")
        self.assertEqual((status, body), (200, (BUILDER_DIR / "Network.xlsx").read_bytes()))
        self.assertIn("Network.xlsx", headers["content-disposition"])


class LegacyTests(ApiCase):
    def test_five_sheet_workbooks_keep_their_summary_and_zip(self) -> None:
        # Names carry a hash of the ZIP, recorded before optional sheets existed.
        for name, book, expected in (("Demo.xlsx", demo_fixed(), "transitlens-demo-07-83960ff6.zip"),
                                     ("Example.xlsx", example(), "transitlens-example-07-fb6538df.zip")):
            status, data = self.post_json("/api/validate", {"workbook": copy.deepcopy(book), "filename": name})
            summary = data["summary"]
            self.assertEqual((status, summary["zipFilename"]), (200, expected))
            self.assertEqual((summary["mappedSheetCount"], summary["expectedSheetCount"]), (5, 5))
            self.assertEqual((summary["routeCount"], summary["routeShortName"]), (1, "07"))
            self.assertEqual(summary["serviceDates"], ["20270108", "20270109"])
            self.assertEqual((summary["calendarCount"], summary["skippedStopCount"]), (0, 0))
            self.assertEqual(summary["routes"][0]["tripCount"], summary["tripCount"])


class UiContractTests(unittest.TestCase):
    def test_ui_names_every_sheet_and_issue_code(self) -> None:
        script = (BUILDER_DIR / "app.js").read_text(encoding="utf-8")
        for sheet in (*engine.REQUIRED_SHEETS, *engine.OPTIONAL_SHEETS):
            self.assertIn(f"name: '{sheet}'", script)
        titles = re.search(r"const ISSUE_TITLES = \{(.*?)\};", script, re.S)[1]
        for code in ("duplicate_route", "exception_type", "removed_date", "unknown_trip", "duplicate_trip",
                     "missing_trip", "unknown_route", "unknown_service", "duplicate_service", "weekday",
                     "date_range", "no_service_days", "trip_stops"):
            self.assertIn(f"{code}:", titles)


if __name__ == "__main__":
    unittest.main()
