"""Write a small synthetic GTFS feed for stop matching tests (standard library only): python make_gtfs_sample.py feed.zip

It fits the timetable in make_pdf_samples.py and the workbook in scripts/qa_offline.py. update_feed() is a second
feed for updates, with a shared service, exceptions and extra files. All stops, positions and times are invented. Line 7 has one stop on each side of the road, and "Tori C" is no longer on the line.
"""
from __future__ import annotations

import csv
import io
import json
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


def update_files() -> dict[str, str]:
    """Service ARKI runs Monday to Friday in January 2027, not on 6 January, and also on Saturday 9 January.

    Lines 5 and 6 share it. Line 5 runs between Satamatie and Äijälä. Stop 0302 is not in the timetable.
    """
    names = [("0301", "Satamatie"), ("0302", "Välipysäkki"), ("0303", "Koulu, piha"), ("0304", "Äijälä"), ("0305", "Äijälä")]
    stops = "".join(f'"{i}","{n}",61.{70 + k},23.{10 + k},"oma {k}"\n' for k, (i, n) in enumerate(names))
    trips, times = [], []

    def add(route, service, trip, minutes, block="", back=False):
        order = (("0305", 0), ("0303", 6), ("0301", 15)) if back else (("0301", 0), ("0302", 4), ("0303", 9), ("0304", 15))
        head = "Satamatie" if back else "Äijälä"
        trips.append(f'{route},{service},{trip},"{head}",{int(back)},{block},1')
        for sequence, (stop, after) in enumerate(order, 1):
            t = minutes * 60 + after * 60 + 20
            clock = f"{t // 3600:02d}:{t // 60 % 60:02d}:{t % 60:02d}"
            times.append(f"{trip},{clock},{clock},{stop},{sequence * 10}")

    for start, block in ((360, "A1"), (420, "A1"), (480, ""), (600, ""), (720, ""), (730, ""), (1430, "")):
        add("L5", "ARKI", f"arki-{start}", start, block)
    for start in (390, 1450):
        add("L5", "ARKI", f"paluu-{start}", start, back=True)
    add("L5", "SU", "su-600", 600)
    for start in (380, 500):
        add("L6", "ARKI", f"kuusi-{start}", start, "A1" if start == 380 else "")
    return {
        "agency.txt": "agency_id,agency_name,agency_url,agency_timezone\nT,Testiliikenne Oy,https://example.com,Europe/Helsinki\n",
        "stops.txt": "stop_id,stop_name,stop_lat,stop_lon,stop_desc\n" + stops,
        "routes.txt": "route_id,agency_id,route_short_name,route_long_name,route_type,route_color\n"
                      "L5,T,5,Satamatie - Äijälä,3,1A4A8F\nL6,T,6,Muu linja,3,\n",
        "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                        "ARKI,1,1,1,1,1,0,0,20270104,20270129\n",
        "calendar_dates.txt": "service_id,date,exception_type\nARKI,20270106,2\nARKI,20270109,1\nSU,20270110,1\nSU,20270106,1\n",
        "trips.txt": "route_id,service_id,trip_id,trip_headsign,direction_id,block_id,wheelchair_accessible\n" + "\n".join(trips) + "\n",
        "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n" + "\n".join(times) + "\n",
        "transfers.txt": "from_stop_id,to_stop_id,transfer_type,from_trip_id,to_trip_id\n0304,0305,1,arki-480,paluu-1450\n",
        "feed_info.txt": "feed_publisher_name,feed_publisher_url,feed_lang\nTestiliikenne Oy,https://example.com,fi\n",
        "oma_tieto.txt": "avain,arvo\nä,ö\n",
    }


def shaped_files() -> dict[str, str]:
    """The feed for updates, with a route shape for line 5 towards Äijälä. It bends once between Koulu and Äijälä."""
    content = update_files()
    header, *trips = content["trips.txt"].splitlines()
    content["trips.txt"] = "\n".join([header + ",shape_id", *(t + (",R5" if t.startswith("L5,") and ",0," in t else ",") for t in trips)]) + "\n"
    points = ("61.70,23.10", "61.71,23.11", "61.72,23.12", "61.725,23.1262", "61.73,23.13")
    content["shapes.txt"] = "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n" + "".join(f"R5,{p},{i}\n" for i, p in enumerate(points, 1))
    return content


def route_files() -> dict[str, str]:
    """The feed with a route shape, for the route editor: exact times at both ends, and three stops that no line serves.

    Kirkonmäki lies on the way, Rantakatu on another road, Saari on a road that is not connected to the others.
    """
    content = shaped_files()
    content["stops.txt"] += ('"0320","Kirkonmäki",61.7151,23.1150,""\n"0321","Rantakatu",61.7200,23.1350,""\n'
                             '"0322","Saari",61.7400,23.1500,""\n')
    header, *rows = content["stop_times.txt"].splitlines()
    ends = {}
    for row in rows:
        ends.setdefault(row.split(",")[0], []).append(row)
    exact = {row for trip in ends.values() for row in (trip[0], trip[-1])}
    content["stop_times.txt"] = "\n".join([header + ",timepoint", *(r + (",1" if r in exact else ",0") for r in rows)]) + "\n"
    return content


def times_files() -> dict[str, str]:
    """The feed for the route editor, for the Timetable Studio: arki-600 waits two minutes at Koulu, arki-660 skips Välipysäkki,
    and arki-720 has no times at Välipysäkki."""
    content = route_files()
    content["stop_times.txt"] = content["stop_times.txt"].replace("arki-600,10:09:20,10:09:20,", "arki-600,10:07:20,10:09:20,").replace("arki-720,12:04:20,12:04:20,", "arki-720,,,")
    content["trips.txt"] += 'L5,ARKI,arki-660,"Äijälä",0,,1,R5\n'
    content["stop_times.txt"] += "".join(f"arki-660,{t},{t},{stop},{n},{exact}\n" for t, stop, n, exact in (("11:00:20", "0301", 10, 1), ("11:08:20", "0303", 20, 0), ("11:14:20", "0304", 30, 1)))
    return content


def roads() -> bytes:
    """Invented roads for route_files(). The old way, a loop by Rantakatu, a footpath, a one-way street and an island."""
    lines = [
        ({"highway": "secondary", "name": "Päätie"}, [(61.70, 23.10), (61.71, 23.11), (61.72, 23.12), (61.725, 23.1262), (61.73, 23.13)]),
        ({"highway": "residential", "name": "Rantakatu"}, [(61.72, 23.12), (61.72, 23.135), (61.73, 23.135), (61.73, 23.13)]),
        ({"highway": "footway"}, [(61.72, 23.135), (61.73, 23.13)]),
        ({"highway": "tertiary", "name": "Kiertotie", "oneway": "yes"}, [(61.70, 23.10), (61.705, 23.115), (61.72, 23.12)]),
        ({"highway": "residential", "name": "Saarentie"}, [(61.74, 23.148), (61.74, 23.152)]),
    ]
    features = [{"type": "Feature", "properties": p, "geometry": {"type": "LineString", "coordinates": [[lon, lat] for lat, lon in points]}}
                for p, points in lines]
    return json.dumps({"type": "FeatureCollection", "attribution": "Synthetic roads (CC0-1.0)", "features": features}, ensure_ascii=False).encode()


def update_feed() -> bytes:
    return feed(update_files())


def feed(content: dict[str, str] | None = None) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in (content or files()).items():
            archive.writestr(zipfile.ZipInfo(name, (2026, 12, 1, 0, 0, 0)), content, zipfile.ZIP_DEFLATED)
    return out.getvalue()


if __name__ == "__main__":
    with open(sys.argv[1] if len(sys.argv) > 1 else "feed.zip", "wb") as target:
        target.write(feed())
