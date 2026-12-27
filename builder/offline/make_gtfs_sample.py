"""Write a small synthetic GTFS feed for stop matching tests (standard library only): python make_gtfs_sample.py feed.zip

It fits the timetable in make_pdf_samples.py and the workbook in scripts/qa_offline.py. All stops, positions
and times are invented. Line 7 has one stop on each side of the road, and "Tori C" is no longer on the line.
"""
import csv
import io
import sys
import unicodedata
import zipfile

STOPS = [  # stop_id, name, lat, lon
    ("0008", "Testilä matkakeskus", "61.5000", "23.7000"),
    ("0009", "Testilä matkakeskus", "61.5004", "23.7006"),
    ("0029", "Äänekylä", "61.5500", "23.8000"),
    ("0030", "Äänekylä", "61.5504", "23.8006"),
    ("0031", "Yötie th", "61.6000", "23.9000"),
    ("0032", "Yötie th", "61.6004", "23.9006"),
    ("0040", "Järvelä", "61.5200", "23.7500"),
    ("0101", "Linja-autoasema B", "61.7000", "23.1000"),
    ("0201", "Tori C", "61.7100", "23.1100"),
    ("0202", "Tori E", "61.7102", "23.1105"),
    ("0300", "Satama", "61.7200", "23.1200"),
    ("0400", unicodedata.normalize("NFD", "Äijälä"), "61.7300", "23.1300"),
    ("0500", 'Kahvila "Pulla", ranta', "61.7400", "23.1400"),
]
LINE_7 = [  # stops, then the times of each trip
    (("0008", "0029", "0031"), ("6:05 6:20 6:45", "7:40 7:52 8:05", "9:30 9:45 10:10", "23:40 23:55 24:20")),
    (("0032", "0030", "0009"), ("7:10 7:35 7:50", "15:10 15:35 15:50")),
]
LINE_8 = [(("0101", "0202", "0300", "0400"), ("8:00 8:05 8:10 8:15", "9:00 9:05 9:10 9:15"))]


def files() -> dict[str, str]:
    def table(header, rows):
        out = io.StringIO()
        writer = csv.writer(out, quoting=csv.QUOTE_ALL)
        writer.writerows([header, *rows])
        return out.getvalue()

    trips, times = [], []
    for route, patterns in (("L7", LINE_7), ("L8", LINE_8)):
        for stops, runs in patterns:
            for run in runs:
                trip = f"trip-{len(trips) + 1}"
                trips.append((route, "S", trip))
                times += [(trip, f"{t}:30", f"{t}:30", stop, i) for i, (stop, t) in enumerate(zip(stops, run.split()), 1)]
    return {
        "agency.txt": table(("agency_id", "agency_name", "agency_url", "agency_timezone"),
                            [("T", "Testiliikenne Oy", "https://example.com", "Europe/Helsinki")]),
        "stops.txt": "\ufeff" + table(("stop_id", "stop_name", "stop_lat", "stop_lon"), STOPS),
        "routes.txt": table(("route_id", "agency_id", "route_short_name", "route_long_name", "route_type"),
                            [("L7", "T", "7", "Testilä - Yötie", 3), ("L8", "T", "8", "Linja-autoasema - Äijälä", 3)]),
        "trips.txt": table(("route_id", "service_id", "trip_id"), trips),
        "stop_times.txt": table(("trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence"), times),
    }


def feed() -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in files().items():
            archive.writestr(name, content)
    return out.getvalue()


if __name__ == "__main__":
    with open(sys.argv[1] if len(sys.argv) > 1 else "feed.zip", "wb") as target:
        target.write(feed())
