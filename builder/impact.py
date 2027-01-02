"""Optional local impact comparison for the GTFS Builder.

``compare`` takes the current GTFS ZIP and an earlier file (a GTFS ZIP or a valid
Builder .xlsx) and counts scheduled service on one date with the TransitLens core.

The core needs DuckDB and pydantic, which export does not, and it reads feeds from
files. So the comparison runs this file as a short-lived child process: the server
never imports those packages, a slow or oversized feed can be stopped, and every
file lives in one private temporary directory that is removed before replying.
Nothing here uses the network.
"""

from __future__ import annotations

import atexit
import base64
import binascii
import csv
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import date
from pathlib import Path
from typing import Any

BUILDER_DIR = Path(__file__).resolve().parent
SOURCE_DIR = BUILDER_DIR.parent / "src"

MAX_BASELINE_BYTES = 8 * 1024 * 1024
MAX_BASELINE_BASE64 = 4 * ((MAX_BASELINE_BYTES + 2) // 3)
MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024
MAX_ZIP_FILES = 200
MAX_FREQUENCY_STOP_TIMES = 5_000_000
TIMEOUT_SECONDS = 60.0

_BASELINE, _CURRENT = "baseline.zip", "current.zip"
_INSTALL_HINT = (
    "Comparison needs optional packages that are not installed. Run: "
    "python -m pip install -r builder/requirements-impact.txt. Validation and export work without them."
)
_one_at_a_time = threading.Lock()  # A comparison may use up to 2 GB of memory.


class ImpactError(ValueError):
    """A comparison that cannot be made, with the HTTP status to reply with."""

    def __init__(self, message: str, status: int = 422) -> None:
        super().__init__(message)
        self.status = status


# ----------------------------------------------------------------------
# Server side: standard library only
# ----------------------------------------------------------------------
def parse_request(payload: dict[str, Any]) -> tuple[str, str, bytes]:
    """Return the checked service date, baseline type (".zip" or ".xlsx") and baseline bytes."""
    day = payload.get("date")
    if not isinstance(day, str) or not re.fullmatch(r"(?:19|[2-9][0-9])[0-9]{2}-[0-9]{2}-[0-9]{2}", day):
        raise ImpactError("Choose a service date as YYYY-MM-DD.", 400)
    try:
        date.fromisoformat(day)
    except ValueError:
        raise ImpactError("Choose a real calendar date as YYYY-MM-DD.", 400) from None

    name = payload.get("baselineName")
    kind = name.strip().lower()[-5:] if isinstance(name, str) else ""
    kind = ".zip" if kind.endswith(".zip") else kind
    if kind not in (".zip", ".xlsx"):
        raise ImpactError("Choose an earlier GTFS .zip or Builder .xlsx file to compare with.", 400)

    encoded = payload.get("baselineBase64")
    if not isinstance(encoded, str) or not encoded:
        raise ImpactError("The file to compare with is empty.", 400)
    if len(encoded) > MAX_BASELINE_BASE64:
        raise ImpactError(f"The file to compare with exceeds {MAX_BASELINE_BYTES // 1024 ** 2} MiB.", 413)
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        raise ImpactError("The file to compare with is not valid base64.", 400) from None
    if len(data) > MAX_BASELINE_BYTES:
        raise ImpactError(f"The file to compare with exceeds {MAX_BASELINE_BYTES // 1024 ** 2} MiB.", 413)
    return day, kind, data


def baseline_zip(engine: Any, kind: str, data: bytes) -> bytes:
    """Return the baseline as GTFS ZIP bytes, building them when it is a workbook."""
    if kind == ".zip":
        return data
    try:
        return engine.build_zip(engine.parse_xlsx(data))
    except ValueError as exc:
        raise ImpactError(f"The workbook to compare with is not valid. {exc}") from exc


@contextmanager
def _private_folder() -> Iterator[str]:
    """Yield a temporary directory only this user can read, and remove it afterwards."""
    folder = tempfile.mkdtemp(prefix="transitlens-impact-")
    # Also runs when the server stops during a comparison.
    atexit.register(shutil.rmtree, folder, ignore_errors=True)
    try:
        yield folder
    finally:
        for _ in range(20):  # On Windows a virus scanner may briefly hold a file.
            shutil.rmtree(folder, ignore_errors=True)
            if not os.path.exists(folder):
                atexit.unregister(shutil.rmtree)
                break
            time.sleep(0.1)
        else:
            print(f"Delete this temporary folder by hand: {folder}", file=sys.stderr, flush=True)


def compare(before_zip: bytes, after_zip: bytes, day: str, *, timeout: float = TIMEOUT_SECONDS) -> dict[str, Any]:
    """Compare two GTFS ZIPs on one service date in a child process."""
    if not _one_at_a_time.acquire(timeout=timeout):
        raise ImpactError("Another comparison is still running. Try again shortly.", 503)
    try:
        with _private_folder() as folder:
            for name, data in ((_BASELINE, before_zip), (_CURRENT, after_zip)):
                (Path(folder) / name).write_bytes(data)
            # The core extracts to the temp directory and DuckDB spills to the working
            # directory. Both are inside this folder, so stopping the child leaves nothing.
            env = {**os.environ, "TMPDIR": folder, "TEMP": folder, "TMP": folder}
            try:
                done = subprocess.run(
                    [sys.executable, str(Path(__file__).resolve()), day],
                    cwd=folder, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout,
                )
            except subprocess.TimeoutExpired:
                raise ImpactError(f"The comparison took longer than {timeout:g} seconds and was stopped.", 504) from None
    finally:
        _one_at_a_time.release()

    try:
        reply = json.loads(done.stdout)
        if "error" in reply:
            raise ImpactError(reply["error"], reply["status"])
        return reply["result"]
    except (json.JSONDecodeError, KeyError, TypeError):
        # Details may name local paths, so they go to the local console only.
        print(done.stderr.decode("utf-8", "replace")[-2000:], file=sys.stderr, flush=True)
        raise ImpactError("The comparison stopped unexpectedly.", 500) from None


# ----------------------------------------------------------------------
# Child process: uses the TransitLens core
# ----------------------------------------------------------------------
_GTFS_DATE = "COALESCE(regexp_full_match(trim({0}), '[0-9]{{8}}') AND TRY_STRPTIME(trim({0}), '%Y%m%d') IS NOT NULL, false)"
_GTFS_TIME = "COALESCE(regexp_full_match(trim({0}), '[0-9]{{1,2}}:[0-5][0-9]:[0-5][0-9]'), false)"
_WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
# The core tolerates these problems, but its counts would then be wrong or incomplete.
_CHECKS = (
    ("trips.txt has an empty or repeated trip_id",
     "SELECT 1 FROM feed.trips GROUP BY trim(trip_id) HAVING COUNT(*) > 1 OR COALESCE(trim(trip_id), '') = ''"),
    ("trips.txt uses a route_id that is not in routes.txt",
     "SELECT 1 FROM feed.trips t WHERE NOT EXISTS "
     "(SELECT 1 FROM feed.routes r WHERE trim(r.route_id) = trim(t.route_id))"),
    ("trips.txt uses a service_id that is not in calendar.txt or calendar_dates.txt",
     "SELECT 1 FROM feed.trips t WHERE NOT EXISTS "
     "(SELECT 1 FROM feed.calendar c WHERE trim(c.service_id) = trim(t.service_id)) AND NOT EXISTS "
     "(SELECT 1 FROM feed.calendar_dates d WHERE trim(d.service_id) = trim(t.service_id))"),
    ("stop_times.txt uses a trip_id that is not in trips.txt",
     "SELECT 1 FROM feed.stop_times s WHERE NOT EXISTS "
     "(SELECT 1 FROM feed.trips t WHERE trim(t.trip_id) = trim(s.trip_id))"),
    ("stop_times.txt uses a stop_id that is not in stops.txt",
     "SELECT 1 FROM feed.stop_times s WHERE NOT EXISTS "
     "(SELECT 1 FROM feed.stops p WHERE trim(p.stop_id) = trim(s.stop_id))"),
    ("stop_times.txt has an invalid or repeated stop_sequence",
     "SELECT 1 FROM feed.stop_times GROUP BY trim(trip_id), TRY_CAST(trim(stop_sequence) AS UINTEGER) "
     "HAVING COUNT(*) > 1 OR TRY_CAST(trim(stop_sequence) AS UINTEGER) IS NULL"),
    ("calendar.txt has a repeated service_id",
     "SELECT 1 FROM feed.calendar GROUP BY trim(service_id) HAVING COUNT(*) > 1"),
    ("calendar.txt has an invalid weekday or date",
     f"SELECT 1 FROM feed.calendar WHERE NOT ({_GTFS_DATE.format('start_date')} AND {_GTFS_DATE.format('end_date')}"
     + "".join(f" AND COALESCE(trim({day}), '') IN ('0', '1')" for day in _WEEKDAYS) + ")"),
    ("calendar_dates.txt has a repeated date for a service",
     "SELECT 1 FROM feed.calendar_dates GROUP BY trim(service_id), trim(date) HAVING COUNT(*) > 1"),
    ("calendar_dates.txt has an invalid date or exception_type",
     f"SELECT 1 FROM feed.calendar_dates WHERE NOT ({_GTFS_DATE.format('date')} "
     "AND COALESCE(trim(exception_type), '') IN ('1', '2'))"),
    ("frequencies.txt has an invalid time or headway_secs",
     f"SELECT 1 FROM feed.frequencies WHERE NOT ({_GTFS_TIME.format('start_time')} "
     f"AND {_GTFS_TIME.format('end_time')} AND COALESCE(TRY_CAST(trim(headway_secs) AS BIGINT), 0) > 0)"),
    # An upper bound, checked before the core creates these rows.
    ("frequencies.txt has too many departures to compare here",
     f"""
     WITH stop_counts AS (SELECT trim(trip_id) AS trip_id, COUNT(*) AS n FROM feed.stop_times GROUP BY 1),
     windows AS (
         SELECT trim(trip_id) AS trip_id, TRY_CAST(trim(headway_secs) AS BIGINT) AS headway,
                (TRY_CAST(split_part(trim(end_time), ':', 1) AS BIGINT)
                 - TRY_CAST(split_part(trim(start_time), ':', 1) AS BIGINT) + 1) * 3600 AS seconds
         FROM feed.frequencies
     )
     SELECT 1 FROM windows JOIN stop_counts USING (trip_id) WHERE seconds > 0
     HAVING SUM(CEIL(1.0 * seconds / headway) * n) > {MAX_FREQUENCY_STOP_TIMES}
     """),
)


_QUOTED_FIELD = re.compile(r'(?:(?<=[,\r\n])|\A)"[^"]*(?:""[^"]*)*"(?=[,\r\n]|\Z)')


def _strict_row_count(path: Path) -> int:
    """Count data rows, refusing CSV that different readers may split differently."""
    with path.open(encoding="utf-8-sig", newline="") as stream:
        text = stream.read()
        if '"' in text and '"' in _QUOTED_FIELD.sub("", text):
            raise ImpactError(f"{path.name} has a misplaced quotation mark")
        stream.seek(0)
        reader = csv.reader(stream, strict=True)
        header = next(reader, [])
        if len({name.strip() for name in header}) != len(header):
            raise ImpactError(f"{path.name} repeats a column name")
        rows = 0
        for row in reader:
            if not row:
                continue
            if len(row) != len(header):
                raise ImpactError(f"{path.name} line {reader.line_num} does not have {len(header)} columns")
            rows += 1
        return rows


def _check_feed(source: Path, label: str, limits: Any) -> None:
    """Refuse a feed whose service the core could not count exactly."""
    import duckdb
    from transitlens.ingest import (
        GTFSSchemaError,
        ZipSafetyError,
        configure_duckdb_connection,
        load_gtfs_into_duckdb,
        safe_extract_gtfs_zip,
    )

    con = duckdb.connect(":memory:")
    try:
        configure_duckdb_connection(con)
        with tempfile.TemporaryDirectory() as folder:
            provenance, files = safe_extract_gtfs_zip(source, Path(folder), limits=limits)
            if any(warning.startswith("Duplicate GTFS filename") for warning in provenance.validation_warnings):
                raise ImpactError("it contains the same GTFS file more than once")
            counted = {
                table: _strict_row_count(files[f"{table}.txt"])
                for table in ("routes", "stops", "trips", "stop_times", "calendar", "calendar_dates", "frequencies")
                if f"{table}.txt" in files
            }
        load_gtfs_into_duckdb(con, "feed", source, limits=limits)
        for table, rows in counted.items():
            if con.execute(f"SELECT COUNT(*) FROM feed.{table}").fetchone()[0] != rows:
                raise ImpactError(f"{table}.txt could not be read reliably")
        for problem, query in _CHECKS:
            if con.execute(f"{query} LIMIT 1").fetchone():
                raise ImpactError(problem)
    except (GTFSSchemaError, ZipSafetyError, ImpactError) as exc:
        raise ImpactError(f"{label} cannot be used: {str(exc).rstrip('.')}.") from exc
    except Exception as exc:  # Damaged or encrypted members, wrong text encoding, malformed CSV.
        print(f"{type(exc).__name__}: {exc}", file=sys.stderr)
        raise ImpactError(f"{label} cannot be read. It is damaged, encrypted or not valid GTFS.") from exc
    finally:
        con.close()


def _changes(records: list[Any], key: str) -> list[dict[str, Any]]:
    return [
        {"id": getattr(r, key), "before": r.departures_a, "after": r.departures_b, "delta": r.departures_delta}
        for r in records if r.departures_delta
    ]


def _run(folder: Path, day: str) -> dict[str, Any]:
    from transitlens import DiffConfig, compare_feeds
    from transitlens.ingest import ZipLimits

    limits = ZipLimits(max_uncompressed_bytes=MAX_UNCOMPRESSED_BYTES, max_files=MAX_ZIP_FILES)
    before, after = folder / _BASELINE, folder / _CURRENT
    _check_feed(before, "The file to compare with", limits)
    _check_feed(after, "The current workbook's feed", limits)
    # The search for renumbered stops is not reported here and can be slow.
    report = compare_feeds(before, after, DiffConfig(service_date=day, spatial_churn_threshold_m=0), limits=limits)

    def totals(side: str) -> dict[str, int]:
        def active(records: list[Any]) -> int:
            return sum(getattr(r, f"departures_{side}") > 0 for r in records)

        return {
            "trips": getattr(report.summary, f"trips_{side}"),
            "departures": getattr(report.summary, f"departures_{side}"),
            "stops": active(report.stops),
            "routes": active(report.routes),
        }

    old, new = totals("a"), totals("b")
    return {
        "date": day,
        "before": old,
        "after": new,
        "delta": {key: new[key] - old[key] for key in old},
        "routes": _changes(report.routes, "route_id"),
        "stops": _changes(report.stops, "stop_id"),
    }


def _main(day: str) -> None:
    if (SOURCE_DIR / "transitlens").is_dir():
        sys.path.insert(0, str(SOURCE_DIR))  # Use the core of this checkout, installed or not.
    try:
        import duckdb  # noqa: F401
        import transitlens  # noqa: F401
    except ImportError as exc:
        print(exc, file=sys.stderr)
        reply: dict[str, Any] = {"error": _INSTALL_HINT, "status": 503}
    else:
        try:
            reply = {"result": _run(Path.cwd(), day)}
        except ImpactError as exc:
            reply = {"error": str(exc), "status": exc.status}
    sys.stdout.write(json.dumps(reply))


if __name__ == "__main__":
    _main(sys.argv[1])
