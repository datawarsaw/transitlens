"""Release QA for the synthetic builder/Network.xlsx (several routes, services and loops).

Exports the workbook, checks loops, skipped stops and holiday exceptions in the GTFS files,
inspects the ZIP and compares service dates with the TransitLens core, and optionally runs
the pinned MobilityData GTFS Validator. Writes the ZIP, diffs, reports and ``manifest.json``.

    python scripts/qa_network.py --out-dir out/network-qa --validator-jar gtfs-validator-cli.jar

Expected values are worked out by hand from builder/make_p2_sample.py, not from the engine.
Shares the validator pin and helpers with qa_builder.py. Any failed check exits non-zero.
"""

from __future__ import annotations

import argparse
import csv
import importlib.metadata
import io
import json
import os
import platform
import shutil
import subprocess
import sys
import zipfile
from collections import Counter
from pathlib import Path

from qa_builder import (
    BUILDER, ROOT, VALIDATION_DATE, VALIDATOR_SHA256, VALIDATOR_VERSION, QAError, check, sha256, validate,
)

WORKBOOK = BUILDER / "Network.xlsx"
STOPS = ("001", "002", "003", "004", "005", "006")
UNSERVED_STOP = "005"  # Every trip has "-" here.
# trip_id -> (route_id, service_id, served stops in order). Skipped rows must leave no gap.
TRIPS = {
    "trip_01": ("R07", "WKD", [("001", "08:00:00"), ("002", "08:10:00"), ("003", "08:20:00"),
                               ("002", "08:30:00"), ("001", "08:40:00")]),
    "trip_02": ("R22", "WKD", [("001", "09:00:00"), ("003", "09:20:00"), ("004", "09:30:00"),
                               ("002", "09:40:00")]),
    "trip_03": ("R07", "WKD", [("001", "23:50:00"), ("002", "24:02:00"), ("003", "24:10:00"),
                               ("004", "24:18:00"), ("001", "24:26:00"), ("006", "24:34:00")]),
    "trip_04": ("R22", "SAT", [("002", "10:00:00"), ("003", "10:10:00"), ("002", "10:20:00"),
                               ("001", "10:30:00"), ("006", "10:40:00")]),
}
# Trips that visit a stop again, with that stop's stop_sequence values.
LOOPS = {
    "trip_01": {"001": [1, 5], "002": [2, 4]},
    "trip_03": {"001": [1, 5]},
    "trip_04": {"002": [1, 3]},
}
CALENDAR = [
    ["WKD", "1", "1", "1", "1", "1", "0", "0", "20270104", "20270131"],
    ["SAT", "0", "0", "0", "0", "0", "1", "0", "20270104", "20270131"],
]
EXCEPTIONS = [["WKD", "20270106", "2"], ["WKD", "20270109", "1"], ["SAT", "20270109", "1"]]
WEEKDAY = ("trip_01", "trip_02", "trip_03")
ACTIVE = {
    "2027-01-07": WEEKDAY,                 # Regular Thursday.
    "2027-01-13": WEEKDAY,                 # Regular Wednesday, a week after the holiday.
    "2027-01-06": (),                      # Holiday Wednesday: WKD removed.
    "2027-01-16": ("trip_04",),            # Regular Saturday.
    "2027-01-09": (*WEEKDAY, "trip_04"),   # Saturday with WKD added; SAT must not count twice.
    "2027-01-10": (),                      # Sunday: no service.
}
COMPARISONS = {
    "holiday-removed": ("2027-01-13", "2027-01-06"),
    "holiday-added": ("2027-01-16", "2027-01-09"),
    "weekday-vs-added": ("2027-01-07", "2027-01-09"),
}
BUILD_SNIPPET = (
    "import sys; sys.path.insert(0, sys.argv[1]); import engine; "
    "sys.stdout.buffer.write(engine.build_zip(engine.parse_xlsx(open(sys.argv[2], 'rb').read())))"
)


def equal(label: str, actual, expected) -> None:
    check(actual == expected, f"{label}: got {actual}, expected {expected}")


def export(engine) -> bytes:
    """Export in this process and in new ones; hash order and time zone must not matter."""
    source = WORKBOOK.read_bytes()
    book = engine.parse_xlsx(source)
    issues = engine.validate(book)
    check(not issues, f"Network.xlsx has errors: {issues}")
    data = engine.build_zip(book)
    check(engine.build_zip(book) == data, "Two exports of the same parsed workbook differ")
    for seed, zone in (("1", "UTC"), ("4242", "America/New_York")):
        run = subprocess.run(
            [sys.executable, "-c", BUILD_SNIPPET, str(BUILDER), str(WORKBOOK)],
            capture_output=True, env={**os.environ, "PYTHONHASHSEED": seed, "TZ": zone},
        )
        check(run.returncode == 0, f"Export in a new process failed: {run.stderr.decode(errors='replace')}")
        check(run.stdout == data, f"Export differs with PYTHONHASHSEED={seed} TZ={zone}")
    print("PASS deterministic: 4 exports in 3 processes are byte-identical")
    return data


def check_files(data: bytes) -> dict:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        tables = {
            name: list(csv.reader(io.StringIO(archive.read(name).decode("utf-8"), newline="")))
            for name in archive.namelist()
        }
    equal("GTFS files", sorted(tables), ["agency.txt", "calendar.txt", "calendar_dates.txt", "routes.txt",
                                         "stop_times.txt", "stops.txt", "trips.txt"])

    def records(name):
        header, *rows = tables[name]
        return [dict(zip(header, row, strict=True)) for row in rows]

    equal("stops.txt", tuple(row["stop_id"] for row in records("stops.txt")), STOPS)
    equal("routes.txt", [(r["route_id"], r["route_short_name"]) for r in records("routes.txt")],
          [("R07", "07"), ("R22", "22")])
    trips = records("trips.txt")
    equal("trips.txt", {t["trip_id"]: (t["route_id"], t["service_id"]) for t in trips},
          {trip: (route, service) for trip, (route, service, _) in TRIPS.items()})
    equal("trips.txt row count", len(trips), len(TRIPS))
    equal("calendar.txt", sorted(tables["calendar.txt"][1:]), sorted(CALENDAR))
    equal("calendar_dates.txt", sorted(tables["calendar_dates.txt"][1:]), sorted(EXCEPTIONS))

    actual: dict[str, list] = {}
    for row in records("stop_times.txt"):
        equal("departure_time", row["departure_time"], row["arrival_time"])
        actual.setdefault(row["trip_id"], []).append(
            (int(row["stop_sequence"]), row["stop_id"], row["arrival_time"]))
    equal("stop_times.txt trips", sorted(actual), sorted(TRIPS))
    loops = {}
    for trip, (_, _, visits) in TRIPS.items():
        equal(f"stop_times.txt {trip}", actual[trip],
              [(seq, stop, clock) for seq, (stop, clock) in enumerate(visits, 1)])
        sequences: dict[str, list[int]] = {}
        for seq, stop, _ in actual[trip]:
            sequences.setdefault(stop, []).append(seq)
        if repeated := {stop: seqs for stop, seqs in sequences.items() if len(seqs) > 1}:
            loops[trip] = repeated
    equal("loops", loops, LOOPS)
    served = {stop for rows in actual.values() for _, stop, _ in rows}
    equal("unserved stops", set(STOPS) - served, {UNSERVED_STOP})
    print(f"PASS loops: {json.dumps(loops, sort_keys=True)}")
    print(f"PASS skipped stops: no rows or sequence gaps; stop {UNSERVED_STOP} is never served")
    return {"loops": loops, "unserved_stops": [UNSERVED_STOP]}


def cli(*args: str) -> dict:
    run = subprocess.run(
        [sys.executable, "-m", "transitlens.cli", *args],
        capture_output=True, encoding="utf-8", env={**os.environ, "PYTHONIOENCODING": "utf-8"},
    )
    check(run.returncode == 0, f"transitlens {args[0]} failed: {run.stderr.strip()}")
    return json.loads(run.stdout)


def inspect(path: Path) -> dict:
    report = cli("inspect", str(path))
    expected = {
        "agency_count": 1, "route_count": 2, "service_id_count": 2, "stop_count": 6, "trip_count": 4,
        "stop_time_count": 20, "overnight_stop_times": 5, "invalid_coordinate_stops": 0,
        "has_calendar": True, "has_calendar_dates": True, "calendar_date_range": ["2027-01-04", "2027-01-31"],
    }
    actual = {key: report[key] for key in expected}
    equal("inspect", actual, expected)
    print(f"PASS inspect: {json.dumps(actual, sort_keys=True)}")
    return actual


def expected_service(day: str) -> dict:
    """Expected trips, departures and overnight trips for one date, from the tables above."""
    routes = {route: {"trips": 0, "departures": 0, "overnight_trips": 0} for route in ("R07", "R22")}
    stops = Counter()
    served = {stop: set() for stop in STOPS}
    for trip in ACTIVE[day]:
        route, _, visits = TRIPS[trip]
        routes[route]["trips"] += 1
        routes[route]["departures"] += len(visits)
        routes[route]["overnight_trips"] += any(clock >= "24:00:00" for _, clock in visits)
        for stop, _ in visits:
            stops[stop] += 1
            served[stop].add(route)
    return {
        "total": {key: sum(route[key] for route in routes.values()) for key in routes["R07"]},
        "routes": routes,
        "stops": {stop: {"departures": stops[stop], "routes_served": len(served[stop])} for stop in STOPS},
    }


def compare(name: str, path: Path, day_a: str, day_b: str, out: Path) -> dict:
    """Diff the feed with itself on two dates and check every count on both sides."""
    report = cli("diff", str(path), str(path), "--date-a", day_a, "--date-b", day_b)
    (out / f"diff-{name}.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    equal(f"{name} dates", (report["parameters"]["resolved_date_a"], report["parameters"]["resolved_date_b"]),
          (day_a, day_b))
    summary = report["summary"]
    routes = {row["route_id"]: row for row in report["routes"]}
    stops = {row["stop_id"]: row for row in report["stops"]}
    equal(f"{name} routes", sorted(routes), ["R07", "R22"])
    equal(f"{name} stops", sorted(stops), sorted(STOPS))
    want = {"a": expected_service(day_a), "b": expected_service(day_b)}
    for side, service in want.items():
        for label, row, values in (
            ("summary", summary, service["total"]),
            *((route, routes[route], values) for route, values in service["routes"].items()),
            *((f"stop {stop}", stops[stop], values) for stop, values in service["stops"].items()),
        ):
            equal(f"{name} {label} side {side}", {key: row[f"{key}_{side}"] for key in values}, values)
    for kind, rows in (("routes", routes), ("stops", stops)):
        for key, row in rows.items():
            same = want["a"][kind][key] == want["b"][kind][key]
            equal(f"{name} {kind} {key} status", row["status"], "unchanged" if same else "changed")
    empty = [side for side, day in (("a", day_a), ("b", day_b)) if not ACTIVE[day]]
    equal(f"{name} ambiguities", [(item["code"], item["details"].get("feed")) for item in report["ambiguities"]],
          [("UNSCHEDULED_DATE_WARNING", side) for side in empty])
    return {"date_a": day_a, "date_b": day_b,
            "trips": [summary["trips_a"], summary["trips_b"]],
            "departures": [summary["departures_a"], summary["departures_b"]]}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out-dir", type=Path, default=ROOT / "out" / "network-qa",
                        help="New or empty directory for the ZIP, diffs, reports and manifest.json.")
    parser.add_argument("--validator-jar", type=Path,
                        help=f"MobilityData GTFS Validator {VALIDATOR_VERSION} CLI jar.")
    parser.add_argument("--java", default=shutil.which("java") or "java", help="Java 17+ executable.")
    args = parser.parse_args()

    import engine

    out = args.out_dir.resolve()
    check(not out.exists() or not any(out.iterdir()), f"{out} is not empty; choose a new directory")
    check(WORKBOOK.is_file(), f"{WORKBOOK} does not exist")
    if args.validator_jar:
        digest = sha256(args.validator_jar.read_bytes())
        check(digest == VALIDATOR_SHA256, f"Validator jar has SHA-256 {digest}, expected {VALIDATOR_SHA256}")

    data = export(engine)
    out.mkdir(parents=True, exist_ok=True)
    path = out / "Network.zip"
    path.write_bytes(data)
    print(f"SHA-256 {path.name}: {sha256(data)}")
    structure = check_files(data)
    inspected = inspect(path)

    self_diffs = {day: compare(f"self-{day}", path, day, day, out) for day in ACTIVE}
    print(f"PASS self diff: no changes on {len(self_diffs)} dates")
    diffs = {}
    for name, (day_a, day_b) in COMPARISONS.items():
        diffs[name] = compare(name, path, day_a, day_b, out)
        print(f"PASS {name}: {json.dumps(diffs[name])}")

    if args.validator_jar:
        validator = {
            "version": VALIDATOR_VERSION, "jar_sha256": VALIDATOR_SHA256, "date": VALIDATION_DATE,
            **validate("Network", path, args.validator_jar.resolve(), args.java, out / "Network-validator"),
        }
    else:
        validator = "not run"
        print("NOT RUN validator: pass --validator-jar to run it")

    manifest = {
        "platform": platform.system(),
        "python": platform.python_version(),
        "openpyxl": importlib.metadata.version("openpyxl"),
        "engine_sha256": sha256((BUILDER / "engine.py").read_bytes().replace(b"\r\n", b"\n")),
        "workbook_sha256": sha256(WORKBOOK.read_bytes()),
        "zip": {"name": path.name, "bytes": len(data), "sha256": sha256(data)},
        "structure": structure,
        "inspect": inspected,
        "self_diffs": self_diffs,
        "diffs": diffs,
        "validator": validator,
    }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {out / 'manifest.json'}")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except QAError as exc:
        print(f"FAIL {exc}", file=sys.stderr)
        raise SystemExit(1)
