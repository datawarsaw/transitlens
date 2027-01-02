"""Release QA for the GTFS Builder, using only its two synthetic sample workbooks.

Checks the timezone database, exports both samples twice, inspects the ZIPs with the
TransitLens core, and optionally runs a pinned MobilityData GTFS Validator on them.
Writes the ZIPs, validator reports and ``manifest.json`` (with SHA-256 hashes).

    python scripts/qa_builder.py --timezone-only
    python scripts/qa_builder.py --out-dir out/builder-qa --validator-jar gtfs-validator-cli.jar

``--timezone-only`` needs just ``builder/requirements.txt``; the rest needs TransitLens.
Any failed check exits non-zero.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
import os
import platform
import shutil
import subprocess
import sys
import zoneinfo
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILDER = ROOT / "builder"
sys.path.insert(0, str(BUILDER))

VALIDATOR_VERSION = "9.0.1"
VALIDATOR_SHA256 = "59616efa88ea0abe83feb00bc961f925e7ac6ea5629bf5e0ca8a1cc6cc4e2ccb"
# Both samples run on 2027-01-08 and 2027-01-09. A fixed date keeps expiry rules repeatable.
VALIDATION_DATE = "2027-01-08"

# Demo.xlsx ships with two deliberate errors. These are the documented corrections.
DEMO_FIXES = {("Times", "D3"): "08:42", ("Times", "A4"): "003"}
# Worked out by hand from builder/make_samples.py.
EXPECTED = {
    "Demo": {"stop_count": 3, "trip_count": 2, "stop_time_count": 6, "overnight_stop_times": 0},
    "Example": {"stop_count": 4, "trip_count": 3, "stop_time_count": 12, "overnight_stop_times": 3},
}


class QAError(Exception):
    """A QA check failed."""


def check(condition: bool, message: str) -> None:
    if not condition:
        raise QAError(message)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def set_cell(book, sheet: str, cell: str, value: str) -> None:
    book[sheet][int(cell[1:]) - 1][ord(cell[0]) - ord("A")] = value


def check_timezones(engine) -> dict:
    """Europe/Paris must resolve from the tzdata package, not only from the host OS."""
    zoneinfo.reset_tzpath(to=[])
    zoneinfo.ZoneInfo.clear_cache()
    try:
        book = engine.parse_xlsx((BUILDER / "Example.xlsx").read_bytes())
        for zone in ("Europe/Paris", "Europe/Warsaw"):
            set_cell(book, "Agency", "D2", zone)
            issues = engine.validate(book)
            check(not issues, f"{zone} was rejected: {issues}")
        set_cell(book, "Agency", "D2", "Europe/Not_A_Zone")
        cells = [(i["sheet"], i["cell"]) for i in engine.validate(book)]
        check(cells == [("Agency", "D2")], f"An unknown timezone was not rejected: {cells}")
    finally:
        zoneinfo.reset_tzpath()
    version = importlib.metadata.version("tzdata")
    print(f"PASS timezones: Europe/Paris resolves from tzdata {version}; unknown zone rejected")
    return {"Europe/Paris": "accepted", "Europe/Not_A_Zone": "rejected", "tzdata": version}


def build_samples(engine) -> dict[str, bytes]:
    """Export both samples, applying the documented corrections to the demo."""
    result = {}
    for name in ("Demo", "Example"):
        source = (BUILDER / f"{name}.xlsx").read_bytes()
        book = engine.parse_xlsx(source)
        if name == "Demo":
            found = {(i["sheet"], i["cell"]) for i in engine.validate(book)}
            check(found == set(DEMO_FIXES), f"Demo.xlsx has unexpected errors: {sorted(found)}")
            for (sheet, cell), value in DEMO_FIXES.items():
                set_cell(book, sheet, cell, value)
        issues = engine.validate(book)
        check(not issues, f"{name}.xlsx still has errors: {issues}")
        data = engine.build_zip(book)
        again = engine.build_zip(engine.parse_xlsx(source) if name == "Example" else book)
        check(data == again, f"{name}: two exports of the same workbook differ")
        result[name] = data
    return result


def inspect(name: str, path: Path) -> dict:
    run = subprocess.run(
        [sys.executable, "-m", "transitlens.cli", "inspect", str(path)],
        capture_output=True, encoding="utf-8", env={**os.environ, "PYTHONIOENCODING": "utf-8"},
    )
    check(run.returncode == 0, f"{name}: transitlens inspect failed: {run.stderr.strip()}")
    report = json.loads(run.stdout)
    expected = {
        **EXPECTED[name],
        "agency_count": 1,
        "route_count": 1,
        "service_id_count": 1,
        "invalid_coordinate_stops": 0,
        "calendar_date_range": ["2027-01-08", "2027-01-09"],
    }
    actual = {key: report[key] for key in expected}
    check(actual == expected, f"{name}: inspect returned {actual}, expected {expected}")
    print(f"PASS inspect {name}: {json.dumps(actual, sort_keys=True)}")
    return actual


def validate(name: str, path: Path, jar: Path, java: str, out: Path) -> dict:
    out.mkdir()
    run = subprocess.run(
        [java, "-jar", str(jar), "-i", str(path), "-o", str(out),
         "-d", VALIDATION_DATE, "-svu", "-p"],
        capture_output=True, encoding="utf-8", errors="replace",
    )
    (out / "validator.log").write_text(run.stdout + run.stderr, encoding="utf-8")
    check(run.returncode == 0, f"{name}: validator exited {run.returncode}; see {out / 'validator.log'}")
    report = json.loads((out / "report.json").read_text(encoding="utf-8"))
    system = json.loads((out / "system_errors.json").read_text(encoding="utf-8"))
    # A validator that did not really run must not look like a clean result.
    version = report["summary"]["validatorVersion"]
    check(version == VALIDATOR_VERSION, f"{name}: unexpected validator version {version}")
    check(not system["notices"], f"{name}: validator system errors: {system['notices']}")
    counts = {"ERROR": 0, "WARNING": 0, "INFO": 0}
    codes: dict[str, list[str]] = {"ERROR": [], "WARNING": [], "INFO": []}
    for notice in report["notices"]:
        counts[notice["severity"]] += notice["totalNotices"]
        codes[notice["severity"]].append(notice["code"])
    print(f"{'FAIL' if counts['ERROR'] else 'PASS'} validator {name}: {json.dumps(counts)} "
          f"{json.dumps({k: sorted(v) for k, v in codes.items() if v})}")
    check(counts["ERROR"] == 0, f"{name}: validator errors: {sorted(codes['ERROR'])}")
    return {"counts": counts, "codes": {k: sorted(v) for k, v in codes.items()}}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--timezone-only", action="store_true", help="Check timezone data and stop.")
    parser.add_argument("--out-dir", type=Path, default=ROOT / "out" / "builder-qa",
                        help="New or empty directory for ZIPs, reports and manifest.json.")
    parser.add_argument("--validator-jar", type=Path,
                        help=f"MobilityData GTFS Validator {VALIDATOR_VERSION} CLI jar.")
    parser.add_argument("--java", default=shutil.which("java") or "java", help="Java 17+ executable.")
    args = parser.parse_args()

    import engine

    timezones = check_timezones(engine)
    if args.timezone_only:
        return 0

    out = args.out_dir.resolve()
    check(not out.exists() or not any(out.iterdir()), f"{out} is not empty; choose a new directory")
    if args.validator_jar:
        digest = sha256(args.validator_jar.read_bytes())
        check(digest == VALIDATOR_SHA256, f"Validator jar has SHA-256 {digest}, expected {VALIDATOR_SHA256}")
    out.mkdir(parents=True, exist_ok=True)

    feeds = {}
    for name, data in build_samples(engine).items():
        path = out / f"{name}.zip"
        path.write_bytes(data)
        feeds[name] = {
            "zip": path.name,
            "bytes": len(data),
            "sha256": sha256(data),
            "workbook_sha256": sha256((BUILDER / f"{name}.xlsx").read_bytes()),
            "corrections": {f"{s}!{c}": v for (s, c), v in DEMO_FIXES.items()} if name == "Demo" else {},
            "inspect": inspect(name, path),
        }
        print(f"SHA-256 {path.name}: {feeds[name]['sha256']}")
    if args.validator_jar:
        for name, feed in feeds.items():
            feed["validator"] = validate(
                name, out / feed["zip"], args.validator_jar.resolve(), args.java, out / f"{name}-validator")
    else:
        print("NOT RUN validator: pass --validator-jar to run it")

    manifest = {
        "platform": platform.system(),
        "python": platform.python_version(),
        "openpyxl": importlib.metadata.version("openpyxl"),
        "engine_sha256": sha256((BUILDER / "engine.py").read_bytes().replace(b"\r\n", b"\n")),
        "timezones": timezones,
        "validator": {
            "version": VALIDATOR_VERSION, "jar_sha256": VALIDATOR_SHA256, "date": VALIDATION_DATE,
        } if args.validator_jar else "not run",
        "feeds": feeds,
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
