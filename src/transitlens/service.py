"""Deterministic GTFS calendar, exception, and overnight time normalization."""

from __future__ import annotations

from datetime import date, timedelta
from typing import Literal

import duckdb

WEEKDAY_COLUMNS = (
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
)


def parse_gtfs_time_to_seconds(value: str | None) -> int | None:
    """Parse GTFS HH:MM:SS time (including overnight >= 24:00:00) into integer seconds."""
    if not value:
        return None
    s = value.strip()
    parts = s.split(":")
    if len(parts) != 3:
        return None
    try:
        hours, minutes, seconds = int(parts[0]), int(parts[1]), int(parts[2])
    except ValueError:
        return None
    if hours < 0 or not (0 <= minutes <= 59) or not (0 <= seconds <= 59):
        return None
    return hours * 3600 + minutes * 60 + seconds


def parse_iso_date(value: str) -> date:
    """Parse YYYY-MM-DD or YYYYMMDD into a Python date."""
    s = value.strip()
    if len(s) == 8 and s.isdigit():
        return date(int(s[0:4]), int(s[4:6]), int(s[6:8]))
    return date.fromisoformat(s)


def format_gtfs_date(d: date) -> str:
    return d.strftime("%Y%m%d")


def get_feed_date_bounds(con: duckdb.DuckDBPyConnection, schema: str) -> tuple[date, date] | None:
    """Return earliest and latest service date present in calendar.txt or calendar_dates.txt."""
    row = con.execute(
        f"""
        WITH all_dates AS (
            SELECT trim(start_date) AS d FROM {schema}.calendar WHERE regexp_matches(trim(COALESCE(start_date, '')), '^[0-9]{{8}}$')
            UNION ALL
            SELECT trim(end_date) AS d FROM {schema}.calendar WHERE regexp_matches(trim(COALESCE(end_date, '')), '^[0-9]{{8}}$')
            UNION ALL
            SELECT trim(date) AS d FROM {schema}.calendar_dates
            WHERE trim(exception_type) = '1' AND regexp_matches(trim(COALESCE(date, '')), '^[0-9]{{8}}$')
        )
        SELECT MIN(d), MAX(d) FROM all_dates
        """
    ).fetchone()
    if not row or not row[0] or not row[1]:
        return None
    return parse_iso_date(row[0]), parse_iso_date(row[1])


def resolve_active_service_ids(
    con: duckdb.DuckDBPyConnection,
    schema: str,
    target_date: date,
) -> set[str]:
    """Compute exact active service_ids on target_date applying calendar.txt + calendar_dates.txt."""
    gtfs_d = format_gtfs_date(target_date)
    weekday_col = WEEKDAY_COLUMNS[target_date.weekday()]

    base_rows = con.execute(
        f"""
        SELECT DISTINCT trim(service_id)
        FROM {schema}.calendar
        WHERE trim({weekday_col}) = '1'
          AND trim(start_date) <= ?
          AND trim(end_date) >= ?
        """,
        [gtfs_d, gtfs_d],
    ).fetchall()
    active = {r[0] for r in base_rows if r[0]}

    exc_rows = con.execute(
        f"""
        SELECT trim(service_id), trim(exception_type)
        FROM {schema}.calendar_dates
        WHERE trim(date) = ?
        """,
        [gtfs_d],
    ).fetchall()

    for service_id, exc_type in exc_rows:
        if not service_id:
            continue
        if exc_type == "1":
            active.add(service_id)
        elif exc_type == "2":
            active.discard(service_id)

    return active


def resolve_representative_date(
    con: duckdb.DuckDBPyConnection,
    schema: str,
    day_type: Literal["weekday", "saturday", "sunday"],
) -> date:
    """Deterministically pick a representative date matching day_type inside feed bounds.

    Scans up to 90 days around the midpoint of the feed calendar span and selects the
    date matching day_type with the highest number of active trips (tie-breaking on earliest date).
    """
    bounds = get_feed_date_bounds(con, schema)
    if bounds is None:
        raise ValueError(f"Feed {schema} has no valid calendar dates to resolve day_type={day_type!r}")

    start_d, end_d = bounds
    span_days = (end_d - start_d).days
    if span_days <= 90:
        scan_start, scan_end = start_d, end_d
    else:
        mid = start_d + timedelta(days=span_days // 2)
        scan_start = max(start_d, mid - timedelta(days=30))
        scan_end = min(end_d, mid + timedelta(days=30))

    target_weekdays = (
        {0, 1, 2, 3, 4}
        if day_type == "weekday"
        else ({5} if day_type == "saturday" else {6})
    )

    # Pre-fetch trip counts per service_id for fast O(1) lookup per candidate date
    svc_trips = dict(
        con.execute(
            f"SELECT trim(service_id), COUNT(*) FROM {schema}.trips GROUP BY 1"
        ).fetchall()
    )

    best_date: date | None = None
    best_count = -1
    cur = scan_start
    while cur <= scan_end:
        if cur.weekday() in target_weekdays:
            active = resolve_active_service_ids(con, schema, cur)
            trip_count = sum(svc_trips.get(sid, 0) for sid in active)
            if trip_count > best_count:
                best_count = trip_count
                best_date = cur
        cur += timedelta(days=1)

    if best_date is None:
        raise ValueError(
            f"No date matching day_type={day_type!r} found in range {start_d.isoformat()}..{end_d.isoformat()}"
        )
    return best_date
