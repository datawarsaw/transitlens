"""Safe GTFS ZIP ingestion, zip-safety guards, schema pre-flight, and DuckDB loading."""

from __future__ import annotations

import csv
import hashlib
import json
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any

import duckdb

from transitlens.models import FeedProvenance

REQUIRED_GTFS_FILES = frozenset(
    {
        "agency.txt",
        "stops.txt",
        "routes.txt",
        "trips.txt",
        "stop_times.txt",
    }
)
CALENDAR_FILES = frozenset({"calendar.txt", "calendar_dates.txt"})
KNOWN_GTFS_FILES = REQUIRED_GTFS_FILES | CALENDAR_FILES | frozenset(
    {
        "feed_info.txt",
        "shapes.txt",
        "frequencies.txt",
    }
)


def configure_duckdb_connection(con: duckdb.DuckDBPyConnection) -> None:
    """Apply conservative resource bounds to an in-memory DuckDB connection."""
    con.execute("SET memory_limit = '2GB'")
    con.execute("SET threads = 4")

DEFAULT_MAX_UNCOMPRESSED_BYTES = 1_500_000_000  # 1.5 GB (handles large metro feeds like HSL)
DEFAULT_MAX_FILES = 200
DEFAULT_MAX_COMPRESSION_RATIO = 150.0


class ZipSafetyError(ValueError):
    """Raised when a GTFS ZIP fails safety checks (corrupt, zip-slip, zip-bomb)."""


class GTFSSchemaError(ValueError):
    """Raised when a GTFS ZIP is missing required files or required columns."""


@dataclass(frozen=True)
class ZipLimits:
    max_uncompressed_bytes: int = DEFAULT_MAX_UNCOMPRESSED_BYTES
    max_files: int = DEFAULT_MAX_FILES
    max_compression_ratio: float = DEFAULT_MAX_COMPRESSION_RATIO


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _validate_member_name(name: str) -> str:
    if "\x00" in name:
        raise ZipSafetyError(f"Null byte in ZIP member path: {name!r}")
    normalized = name.replace("\\", "/")
    if normalized.startswith("/") or ":" in normalized:
        raise ZipSafetyError(f"Unsafe absolute or drive-prefixed ZIP member path: {name!r}")
    parts = PurePosixPath(normalized).parts
    if any(part == ".." for part in parts):
        raise ZipSafetyError(f"Zip-slip path traversal detected in member: {name!r}")
    return normalized


def safe_extract_gtfs_zip(
    zip_path: Path,
    dest_dir: Path,
    limits: ZipLimits | None = None,
) -> tuple[FeedProvenance, dict[str, Path]]:
    """Validate and safely extract GTFS .txt files from a ZIP archive."""
    limits = limits or ZipLimits()
    if not zip_path.exists() or not zip_path.is_file():
        raise ZipSafetyError(f"GTFS ZIP file does not exist: {zip_path}")

    size_bytes = zip_path.stat().st_size
    if size_bytes == 0:
        raise ZipSafetyError(f"GTFS ZIP file is empty: {zip_path}")

    file_hash = sha256_file(zip_path)
    warnings: list[str] = []
    extracted: dict[str, Path] = {}

    try:
        zf = zipfile.ZipFile(zip_path, "r")
    except zipfile.BadZipFile as exc:
        raise ZipSafetyError(f"Invalid or corrupted ZIP archive: {zip_path.name}") from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > limits.max_files:
            raise ZipSafetyError(
                f"ZIP contains {len(infos)} entries, exceeding max_files={limits.max_files}"
            )

        total_uncompressed = 0
        total_compressed = 0
        for info in infos:
            norm_name = _validate_member_name(info.filename)
            if info.is_dir():
                continue

            total_uncompressed += info.file_size
            total_compressed += info.compress_size
            if total_uncompressed > limits.max_uncompressed_bytes:
                raise ZipSafetyError(
                    f"Uncompressed ZIP size exceeds limit ({limits.max_uncompressed_bytes} bytes)"
                )

            if info.file_size > 1_000_000 and info.compress_size > 0:
                ratio = info.file_size / info.compress_size
                if ratio > limits.max_compression_ratio:
                    raise ZipSafetyError(
                        f"Suspicious compression ratio ({ratio:.1f}x) in {norm_name}"
                    )

            if total_uncompressed > 10_000_000 and total_compressed > 0:
                whole_ratio = total_uncompressed / total_compressed
                if whole_ratio > limits.max_compression_ratio:
                    raise ZipSafetyError(
                        f"Suspicious whole-archive compression ratio ({whole_ratio:.1f}x)"
                    )

            basename = PurePosixPath(norm_name).name
            key = basename.lower()
            if key not in KNOWN_GTFS_FILES:
                continue
            if key in extracted:
                warnings.append(f"Duplicate GTFS filename ignored: {norm_name}")
                continue

            out_path = dest_dir / key
            with zf.open(info, "r") as src, out_path.open("wb") as dst:
                written = 0
                while True:
                    chunk = src.read(1024 * 1024)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > limits.max_uncompressed_bytes:
                        raise ZipSafetyError(f"Streamed extraction exceeded byte limit in {norm_name}")
                    dst.write(chunk)
            extracted[key] = out_path

    present = sorted(extracted.keys())
    missing_req = sorted(REQUIRED_GTFS_FILES - set(present))
    if missing_req:
        raise GTFSSchemaError(
            f"Missing required GTFS files in {zip_path.name}: {', '.join(missing_req)}"
        )

    if not (CALENDAR_FILES & set(present)):
        raise GTFSSchemaError(
            f"Missing calendar definition in {zip_path.name}: require calendar.txt or calendar_dates.txt"
        )

    feed_info: dict[str, str] = {}
    if "feed_info.txt" in extracted:
        try:
            with extracted["feed_info.txt"].open("r", encoding="utf-8-sig", newline="") as f:
                reader = csv.DictReader(f)
                first_row = next(reader, None)
                if first_row:
                    feed_info = {
                        k.strip(): (v.strip() if v is not None else "")
                        for k, v in first_row.items()
                        if k and v is not None and v.strip() != ""
                    }
        except Exception as exc:
            warnings.append(f"Could not parse feed_info.txt: {exc}")
    else:
        warnings.append("feed_info.txt is absent; feed version metadata unavailable.")

    provenance = FeedProvenance(
        label=zip_path.name,
        sha256=file_hash,
        size_bytes=size_bytes,
        files_present=present,
        feed_info=feed_info,
        validation_status="warnings" if warnings else "passed_preflight",
        validation_warnings=warnings,
    )
    return provenance, extracted


def _read_csv_headers(path: Path) -> list[str]:
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.reader(f)
        header = next(reader, None)
        if not header:
            return []
        return [col.strip().lstrip("\ufeff") for col in header]


def _load_csv_table(con: duckdb.DuckDBPyConnection, schema: str, table: str, path: Path) -> list[str]:
    headers = _read_csv_headers(path)
    if not headers:
        raise GTFSSchemaError(f"Empty GTFS CSV file: {path.name}")
    sql_path = str(path).replace("'", "''")
    # State the GTFS dialect: when DuckDB guesses it, "Via ""Old"", north" can split at the comma.
    # With null_padding, only the slower sequential reader accepts line breaks inside quotes.
    for parallel in ("true", "false"):
        try:
            con.execute(
                f"""
                CREATE TABLE {schema}.{table} AS
                SELECT * FROM read_csv(
                    '{sql_path}',
                    header=true,
                    delim=',',
                    quote='"',
                    escape='"',
                    all_varchar=true,
                    ignore_errors=false,
                    null_padding=true,
                    strict_mode=false,
                    parallel={parallel}
                )
                """
            )
            break
        except duckdb.Error:
            if parallel == "false":
                raise
    return headers


def _ensure_columns(
    con: duckdb.DuckDBPyConnection,
    schema: str,
    table: str,
    existing: set[str],
    required: set[str],
    optional: set[str],
) -> None:
    missing = sorted(required - existing)
    if missing:
        raise GTFSSchemaError(f"Table {table}.txt missing required columns: {', '.join(missing)}")
    for col in sorted(optional - existing):
        con.execute(f'ALTER TABLE {schema}.{table} ADD COLUMN "{col}" VARCHAR')


def load_gtfs_into_duckdb(
    con: duckdb.DuckDBPyConnection,
    schema: str,
    zip_path: Path,
    limits: ZipLimits | None = None,
) -> FeedProvenance:
    """Safely extract and load a GTFS ZIP into a dedicated DuckDB schema."""
    con.execute(f"CREATE SCHEMA IF NOT EXISTS {schema}")
    with tempfile.TemporaryDirectory(prefix=f"transitlens_{schema}_") as tmp:
        provenance, files = safe_extract_gtfs_zip(zip_path, Path(tmp), limits=limits)

        # Load required tables with column normalization
        agency_cols = set(_load_csv_table(con, schema, "agency", files["agency.txt"]))
        _ensure_columns(
            con,
            schema,
            "agency",
            agency_cols,
            required={"agency_name"},
            optional={"agency_id", "agency_url", "agency_timezone"},
        )

        stops_cols = set(_load_csv_table(con, schema, "stops", files["stops.txt"]))
        _ensure_columns(
            con,
            schema,
            "stops",
            stops_cols,
            required={"stop_id", "stop_name", "stop_lat", "stop_lon"},
            optional={"stop_code", "location_type", "parent_station"},
        )

        routes_cols = set(_load_csv_table(con, schema, "routes", files["routes.txt"]))
        _ensure_columns(
            con,
            schema,
            "routes",
            routes_cols,
            required={"route_id", "route_type"},
            optional={"agency_id", "route_short_name", "route_long_name"},
        )

        trips_cols = set(_load_csv_table(con, schema, "trips", files["trips.txt"]))
        _ensure_columns(
            con,
            schema,
            "trips",
            trips_cols,
            required={"route_id", "service_id", "trip_id"},
            optional={"trip_headsign", "direction_id", "shape_id"},
        )

        st_cols = set(_load_csv_table(con, schema, "stop_times", files["stop_times.txt"]))
        _ensure_columns(
            con,
            schema,
            "stop_times",
            st_cols,
            required={"trip_id", "stop_id", "stop_sequence"},
            optional={"arrival_time", "departure_time"},
        )

        # Calendar tables (optional individually, at least one guaranteed present)
        if "calendar.txt" in files:
            cal_cols = set(_load_csv_table(con, schema, "calendar", files["calendar.txt"]))
            _ensure_columns(
                con,
                schema,
                "calendar",
                cal_cols,
                required={
                    "service_id",
                    "monday",
                    "tuesday",
                    "wednesday",
                    "thursday",
                    "friday",
                    "saturday",
                    "sunday",
                    "start_date",
                    "end_date",
                },
                optional=set(),
            )
        else:
            con.execute(
                f"""
                CREATE TABLE {schema}.calendar (
                    service_id VARCHAR, monday VARCHAR, tuesday VARCHAR, wednesday VARCHAR,
                    thursday VARCHAR, friday VARCHAR, saturday VARCHAR, sunday VARCHAR,
                    start_date VARCHAR, end_date VARCHAR
                )
                """
            )

        if "calendar_dates.txt" in files:
            cd_cols = set(_load_csv_table(con, schema, "calendar_dates", files["calendar_dates.txt"]))
            _ensure_columns(
                con,
                schema,
                "calendar_dates",
                cd_cols,
                required={"service_id", "date", "exception_type"},
                optional=set(),
            )
        else:
            con.execute(
                f"""
                CREATE TABLE {schema}.calendar_dates (
                    service_id VARCHAR, date VARCHAR, exception_type VARCHAR
                )
                """
            )

        if "frequencies.txt" in files:
            freq_cols = set(_load_csv_table(con, schema, "frequencies", files["frequencies.txt"]))
            _ensure_columns(
                con,
                schema,
                "frequencies",
                freq_cols,
                required={"trip_id", "start_time", "end_time", "headway_secs"},
                optional={"exact_times"},
            )
        else:
            con.execute(
                f"""
                CREATE TABLE {schema}.frequencies (
                    trip_id VARCHAR, start_time VARCHAR, end_time VARCHAR,
                    headway_secs VARCHAR, exact_times VARCHAR
                )
                """
            )

        # Fast view for inspect_feed; active diff queries filter by active_trips BEFORE parsing times
        con.execute(
            f"""
            CREATE VIEW {schema}.stop_times_parsed AS
            SELECT
                trim(trip_id) AS trip_id,
                trim(stop_id) AS stop_id,
                TRY_CAST(trim(stop_sequence) AS INTEGER) AS stop_sequence,
                trim(departure_time) AS departure_time,
                trim(arrival_time) AS arrival_time,
                CASE
                    WHEN length(trim(COALESCE(departure_time, ''))) >= 7
                         AND TRY_CAST(split_part(trim(departure_time), ':', 1) AS INTEGER) >= 0
                         AND TRY_CAST(split_part(trim(departure_time), ':', 2) AS INTEGER) BETWEEN 0 AND 59
                         AND TRY_CAST(split_part(trim(departure_time), ':', 3) AS INTEGER) BETWEEN 0 AND 59
                    THEN
                        CAST(split_part(trim(departure_time), ':', 1) AS INTEGER) * 3600
                        + CAST(split_part(trim(departure_time), ':', 2) AS INTEGER) * 60
                        + CAST(split_part(trim(departure_time), ':', 3) AS INTEGER)
                    ELSE NULL
                END AS departure_sec
            FROM {schema}.stop_times
            """
        )

    return provenance


def parse_gtfs_validator_report(report_path: str | Path) -> dict[str, Any]:
    """Parse MobilityData canonical gtfs-validator report.json into a bounded provenance summary."""
    path = Path(report_path)
    data = json.loads(path.read_text(encoding="utf-8"))
    notices = data.get("notices", [])
    if not isinstance(notices, list):
        raise ValueError("Invalid gtfs-validator report.json: expected 'notices' list.")
    counts = {"ERROR": 0, "WARNING": 0, "INFO": 0}
    top_errors: list[dict[str, Any]] = []
    for n in notices:
        sev = str(n.get("severity", "INFO")).upper()
        total = int(n.get("totalNotices", 1))
        counts[sev] = counts.get(sev, 0) + total
        if sev == "ERROR" and len(top_errors) < 10:
            top_errors.append({"code": str(n.get("code", "")), "total": total})
    return {
        "source": "MobilityData/gtfs-validator",
        "report_file": path.name,
        "error_count": counts.get("ERROR", 0),
        "warning_count": counts.get("WARNING", 0),
        "info_count": counts.get("INFO", 0),
        "top_errors": top_errors,
    }
