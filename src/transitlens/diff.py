"""Deterministic GTFS feed inspection and two-version diff engine."""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any

import duckdb

from transitlens.ingest import (
    ZipLimits,
    configure_duckdb_connection,
    load_gtfs_into_duckdb,
    parse_gtfs_validator_report,
)
from transitlens.models import (
    AmbiguityWarning,
    DiffConfig,
    DiffReport,
    DiffSummary,
    FeedInspection,
    ResolvedParameters,
    RouteDiffRecord,
    StopDiffRecord,
)
from transitlens.service import (
    get_feed_date_bounds,
    parse_gtfs_time_to_seconds,
    parse_iso_date,
    resolve_active_service_ids,
    resolve_representative_date,
)


def haversine_meters(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Exact great-circle distance in meters between two WGS84 points."""
    r = 6_371_000.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2.0) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlam / 2.0) ** 2
    return 2.0 * r * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))


def _is_valid_coord(lat: float | None, lon: float | None) -> bool:
    if lat is None or lon is None:
        return False
    return -90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0


def _try_float(val: Any) -> float | None:
    if val is None:
        return None
    s = str(val).strip()
    if not s:
        return None
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except ValueError:
        return None


def inspect_feed(zip_path: str | Path, limits: ZipLimits | None = None) -> FeedInspection:
    """Safely ingest and summarize a single GTFS Schedule ZIP."""
    path = Path(zip_path)
    con = duckdb.connect(":memory:")
    configure_duckdb_connection(con)
    try:
        prov = load_gtfs_into_duckdb(con, "feed", path, limits=limits)
        bounds = get_feed_date_bounds(con, "feed")
        counts = con.execute(
            """
            SELECT
                (SELECT COUNT(*) FROM feed.agency),
                (SELECT COUNT(*) FROM feed.routes),
                (SELECT COUNT(*) FROM feed.stops),
                (SELECT COUNT(*) FROM feed.trips),
                (SELECT COUNT(*) FROM feed.stop_times),
                (SELECT COUNT(DISTINCT trim(service_id)) FROM feed.trips),
                (SELECT COUNT(*) FROM feed.stop_times_parsed WHERE departure_sec >= 86400),
                (SELECT COUNT(*) FROM feed.stops
                 WHERE TRY_CAST(trim(stop_lat) AS DOUBLE) IS NULL
                    OR TRY_CAST(trim(stop_lon) AS DOUBLE) IS NULL
                    OR TRY_CAST(trim(stop_lat) AS DOUBLE) < -90
                    OR TRY_CAST(trim(stop_lat) AS DOUBLE) > 90
                    OR TRY_CAST(trim(stop_lon) AS DOUBLE) < -180
                    OR TRY_CAST(trim(stop_lon) AS DOUBLE) > 180)
            """
        ).fetchone()
        return FeedInspection(
            provenance=prov,
            agency_count=int(counts[0]),
            route_count=int(counts[1]),
            stop_count=int(counts[2]),
            trip_count=int(counts[3]),
            stop_time_count=int(counts[4]),
            service_id_count=int(counts[5]),
            calendar_date_range=(bounds[0].isoformat(), bounds[1].isoformat()) if bounds else None,
            has_calendar="calendar.txt" in prov.files_present,
            has_calendar_dates="calendar_dates.txt" in prov.files_present,
            has_shapes="shapes.txt" in prov.files_present,
            overnight_stop_times=int(counts[6]),
            invalid_coordinate_stops=int(counts[7]),
        )
    finally:
        con.close()


def _materialize_active_views(
    con: duckdb.DuckDBPyConnection,
    schema: str,
    active_services: set[str],
    win_start_sec: int | None,
    win_end_sec: int | None,
) -> int:
    """Materialize active trips and stop_times (expanding frequencies.txt if present).

    Returns the number of frequency-based trip instances expanded for provenance.
    """
    con.execute(f"CREATE TABLE {schema}.active_services (service_id VARCHAR)")
    if active_services:
        con.executemany(
            f"INSERT INTO {schema}.active_services VALUES (?)",
            [(sid,) for sid in sorted(active_services)],
        )

    time_filter = ""
    if win_start_sec is not None:
        time_filter += f" AND departure_sec >= {int(win_start_sec)}"
    if win_end_sec is not None:
        time_filter += f" AND departure_sec < {int(win_end_sec)}"

    con.execute(
        f"""
        CREATE TABLE {schema}.active_trips AS
        SELECT
            trim(t.trip_id) AS trip_id,
            trim(t.route_id) AS route_id,
            trim(t.service_id) AS service_id,
            COALESCE(trim(t.direction_id), '') AS direction_id
        FROM {schema}.trips t
        INNER JOIN {schema}.active_services s ON trim(t.service_id) = s.service_id
        """
    )

    freq_count = int(con.execute(f"SELECT COUNT(*) FROM {schema}.frequencies").fetchone()[0])

    # Join raw stop_times with active_trips FIRST so time parsing only touches active rows (~14x faster on 10M-row feeds)
    con.execute(
        f"""
        CREATE TABLE {schema}.active_stop_times_raw AS
        SELECT
            trim(st.trip_id) AS trip_id,
            t.route_id,
            t.direction_id,
            trim(st.stop_id) AS stop_id,
            TRY_CAST(trim(st.stop_sequence) AS INTEGER) AS stop_sequence,
            CASE
                WHEN length(trim(COALESCE(st.departure_time, ''))) >= 7
                     AND TRY_CAST(split_part(trim(st.departure_time), ':', 1) AS BIGINT) BETWEEN 0 AND 99
                     AND TRY_CAST(split_part(trim(st.departure_time), ':', 2) AS BIGINT) BETWEEN 0 AND 59
                     AND TRY_CAST(split_part(trim(st.departure_time), ':', 3) AS BIGINT) BETWEEN 0 AND 59
                THEN
                    CAST(split_part(trim(st.departure_time), ':', 1) AS BIGINT) * 3600
                    + CAST(split_part(trim(st.departure_time), ':', 2) AS BIGINT) * 60
                    + CAST(split_part(trim(st.departure_time), ':', 3) AS BIGINT)
                ELSE NULL
            END AS departure_sec
        FROM {schema}.stop_times st
        INNER JOIN {schema}.active_trips t ON trim(st.trip_id) = t.trip_id
        """
    )

    if freq_count == 0:
        con.execute(
            f"""
            CREATE TABLE {schema}.active_stop_times AS
            SELECT * FROM {schema}.active_stop_times_raw
            WHERE 1=1 {time_filter}
            """
        )
        return 0

    # Parse valid frequencies.txt rows for active trips and expand into deterministic headway instances
    con.execute(
        f"""
        CREATE TABLE {schema}.freq_instances AS
        WITH parsed AS (
            SELECT
                trim(f.trip_id) AS trip_id,
                CAST(split_part(trim(f.start_time), ':', 1) AS BIGINT) * 3600
                    + CAST(split_part(trim(f.start_time), ':', 2) AS BIGINT) * 60
                    + CAST(split_part(trim(f.start_time), ':', 3) AS BIGINT) AS start_sec,
                CAST(split_part(trim(f.end_time), ':', 1) AS BIGINT) * 3600
                    + CAST(split_part(trim(f.end_time), ':', 2) AS BIGINT) * 60
                    + CAST(split_part(trim(f.end_time), ':', 3) AS BIGINT) AS end_sec,
                TRY_CAST(trim(f.headway_secs) AS BIGINT) AS headway_secs
            FROM {schema}.frequencies f
            INNER JOIN {schema}.active_trips t ON trim(f.trip_id) = t.trip_id
            WHERE length(trim(COALESCE(f.start_time, ''))) >= 7
              AND length(trim(COALESCE(f.end_time, ''))) >= 7
              AND TRY_CAST(split_part(trim(f.start_time), ':', 1) AS BIGINT) BETWEEN 0 AND 99
              AND TRY_CAST(split_part(trim(f.end_time), ':', 1) AS BIGINT) BETWEEN 0 AND 99
              AND TRY_CAST(trim(f.headway_secs) AS BIGINT) > 0
        ),
        expanded AS (
            SELECT
                trip_id,
                unnest(generate_series(start_sec, end_sec - 1, headway_secs)) AS instance_start_sec
            FROM parsed
            WHERE end_sec > start_sec
        )
        SELECT DISTINCT trip_id, instance_start_sec FROM expanded
        """
    )

    expanded_instances = int(con.execute(f"SELECT COUNT(*) FROM {schema}.freq_instances").fetchone()[0])

    con.execute(
        f"""
        CREATE TABLE {schema}.active_stop_times AS
        WITH freq_trip_ids AS (
            SELECT DISTINCT trip_id FROM {schema}.freq_instances
        ),
        base_offsets AS (
            SELECT trip_id, MIN(departure_sec) AS base_dep_sec
            FROM {schema}.active_stop_times_raw
            WHERE departure_sec IS NOT NULL
            GROUP BY 1
        ),
        combined AS (
            -- Regular schedule-based trips (not overridden by frequencies.txt)
            SELECT
                r.trip_id,
                r.route_id,
                r.direction_id,
                r.stop_id,
                r.stop_sequence,
                r.departure_sec
            FROM {schema}.active_stop_times_raw r
            LEFT JOIN freq_trip_ids ft ON r.trip_id = ft.trip_id
            WHERE ft.trip_id IS NULL

            UNION ALL

            -- Frequency-expanded trips
            SELECT
                r.trip_id || '#freq_' || CAST(fi.instance_start_sec AS VARCHAR) AS trip_id,
                r.route_id,
                r.direction_id,
                r.stop_id,
                r.stop_sequence,
                CASE
                    WHEN r.departure_sec IS NOT NULL AND bo.base_dep_sec IS NOT NULL
                    THEN fi.instance_start_sec + (r.departure_sec - bo.base_dep_sec)
                    ELSE NULL
                END AS departure_sec
            FROM {schema}.active_stop_times_raw r
            INNER JOIN {schema}.freq_instances fi ON r.trip_id = fi.trip_id
            LEFT JOIN base_offsets bo ON r.trip_id = bo.trip_id
        )
        SELECT * FROM combined
        WHERE 1=1 {time_filter}
        """
    )
    return expanded_instances


def _fetch_route_metrics(con: duckdb.DuckDBPyConnection, schema: str) -> dict[str, dict[str, Any]]:
    meta_rows = con.execute(
        f"""
        SELECT
            trim(route_id),
            COALESCE(trim(route_short_name), ''),
            COALESCE(trim(route_long_name), ''),
            COALESCE(trim(route_type), '')
        FROM {schema}.routes
        """
    ).fetchall()

    metrics: dict[str, dict[str, Any]] = {}
    for rid, short_n, long_n, rtype in meta_rows:
        if not rid:
            continue
        metrics[rid] = {
            "route_short_name": short_n,
            "route_long_name": long_n,
            "route_type": rtype,
            "trips": 0,
            "departures": 0,
            "overnight_trips": 0,
            "avg_headway_min": None,
        }

    # Active trip & departure counts per route (only trips with >=1 stop_time inside window)
    agg_rows = con.execute(
        f"""
        WITH trip_summary AS (
            SELECT
                route_id,
                trip_id,
                direction_id,
                COUNT(*) AS dep_count,
                MIN(departure_sec) AS first_dep_sec,
                MAX(CASE WHEN departure_sec >= 86400 THEN 1 ELSE 0 END) AS is_overnight
            FROM {schema}.active_stop_times
            GROUP BY 1, 2, 3
        )
        SELECT
            route_id,
            COUNT(*) AS trips,
            SUM(dep_count) AS departures,
            SUM(is_overnight) AS overnight_trips
        FROM trip_summary
        GROUP BY 1
        """
    ).fetchall()

    for rid, trips, deps, overnight in agg_rows:
        if rid not in metrics:
            metrics[rid] = {
                "route_short_name": "",
                "route_long_name": "",
                "route_type": "",
                "trips": 0,
                "departures": 0,
                "overnight_trips": 0,
                "avg_headway_min": None,
            }
        metrics[rid]["trips"] = int(trips)
        metrics[rid]["departures"] = int(deps)
        metrics[rid]["overnight_trips"] = int(overnight)

    # Deterministic average headway in minutes across consecutive trip starts per (route_id, direction_id)
    hw_rows = con.execute(
        f"""
        WITH trip_starts AS (
            SELECT
                route_id,
                direction_id,
                trip_id,
                MIN(departure_sec) AS first_dep_sec
            FROM {schema}.active_stop_times
            WHERE departure_sec IS NOT NULL
            GROUP BY 1, 2, 3
        ),
        ordered AS (
            SELECT
                route_id,
                direction_id,
                first_dep_sec,
                first_dep_sec - LAG(first_dep_sec) OVER (
                    PARTITION BY route_id, direction_id
                    ORDER BY first_dep_sec, trip_id
                ) AS gap_sec
            FROM trip_starts
        )
        SELECT
            route_id,
            ROUND(AVG(gap_sec) / 60.0, 2) AS avg_headway_min
        FROM ordered
        WHERE gap_sec IS NOT NULL AND gap_sec > 0
        GROUP BY 1
        """
    ).fetchall()

    for rid, avg_hw in hw_rows:
        if rid in metrics and avg_hw is not None:
            metrics[rid]["avg_headway_min"] = float(avg_hw)

    return metrics


def _fetch_stop_metrics(con: duckdb.DuckDBPyConnection, schema: str) -> dict[str, dict[str, Any]]:
    meta_rows = con.execute(
        f"""
        SELECT
            trim(stop_id),
            COALESCE(trim(stop_name), ''),
            trim(stop_lat),
            trim(stop_lon)
        FROM {schema}.stops
        """
    ).fetchall()

    stops: dict[str, dict[str, Any]] = {}
    for sid, name, lat_raw, lon_raw in meta_rows:
        if not sid:
            continue
        stops[sid] = {
            "stop_name": name,
            "stop_lat": _try_float(lat_raw),
            "stop_lon": _try_float(lon_raw),
            "departures": 0,
            "routes_served": 0,
        }

    agg_rows = con.execute(
        f"""
        SELECT
            stop_id,
            COUNT(*) AS departures,
            COUNT(DISTINCT route_id) AS routes_served
        FROM {schema}.active_stop_times
        GROUP BY 1
        """
    ).fetchall()

    for sid, deps, rcount in agg_rows:
        if sid not in stops:
            stops[sid] = {
                "stop_name": "",
                "stop_lat": None,
                "stop_lon": None,
                "departures": 0,
                "routes_served": 0,
            }
        stops[sid]["departures"] = int(deps)
        stops[sid]["routes_served"] = int(rcount)

    return stops


def compare_feeds(
    feed_a_zip: str | Path,
    feed_b_zip: str | Path,
    config: DiffConfig | None = None,
    limits: ZipLimits | None = None,
    validator_report_a: str | Path | None = None,
    validator_report_b: str | Path | None = None,
    attribution: str | None = None,
) -> DiffReport:
    """Compute a deterministic, source-linked diff between two GTFS Schedule ZIP feeds."""
    cfg = config or DiffConfig(day_type="weekday")

    win_start_sec = parse_gtfs_time_to_seconds(cfg.time_window_start) if cfg.time_window_start else None
    win_end_sec = parse_gtfs_time_to_seconds(cfg.time_window_end) if cfg.time_window_end else None
    if cfg.time_window_start and win_start_sec is None:
        raise ValueError(f"Invalid time_window_start: {cfg.time_window_start!r}")
    if cfg.time_window_end and win_end_sec is None:
        raise ValueError(f"Invalid time_window_end: {cfg.time_window_end!r}")
    if win_start_sec is not None and win_end_sec is not None and win_end_sec <= win_start_sec:
        raise ValueError("time_window_end must be strictly greater than time_window_start")

    con = duckdb.connect(":memory:")
    configure_duckdb_connection(con)
    try:
        prov_a = load_gtfs_into_duckdb(con, "a", Path(feed_a_zip), limits=limits)
        prov_b = load_gtfs_into_duckdb(con, "b", Path(feed_b_zip), limits=limits)
        if validator_report_a is not None:
            prov_a.validator_summary = parse_gtfs_validator_report(validator_report_a)
            if prov_a.validator_summary["error_count"] > 0:
                prov_a.validation_status = "warnings"
        if validator_report_b is not None:
            prov_b.validator_summary = parse_gtfs_validator_report(validator_report_b)
            if prov_b.validator_summary["error_count"] > 0:
                prov_b.validation_status = "warnings"

        # Resolve comparison dates deterministically
        if cfg.service_date_a and cfg.service_date_b:
            date_a = parse_iso_date(cfg.service_date_a)
            date_b = parse_iso_date(cfg.service_date_b)
            mode = "explicit_per_feed_dates"
        elif cfg.service_date:
            date_a = parse_iso_date(cfg.service_date)
            date_b = date_a
            mode = "explicit_shared_date"
        else:
            day_type = cfg.day_type or "weekday"
            date_a = resolve_representative_date(con, "a", day_type)
            date_b = resolve_representative_date(con, "b", day_type)
            mode = f"representative_{day_type}"

        active_a = resolve_active_service_ids(con, "a", date_a)
        active_b = resolve_active_service_ids(con, "b", date_b)

        freq_expanded_a = _materialize_active_views(con, "a", active_a, win_start_sec, win_end_sec)
        freq_expanded_b = _materialize_active_views(con, "b", active_b, win_start_sec, win_end_sec)

        routes_a = _fetch_route_metrics(con, "a")
        routes_b = _fetch_route_metrics(con, "b")
        stops_a = _fetch_stop_metrics(con, "a")
        stops_b = _fetch_stop_metrics(con, "b")

        ambiguities: list[AmbiguityWarning] = []

        # Record transparent provenance when frequencies.txt headway trips are expanded
        for label_key, prov, expanded_n in (("a", prov_a, freq_expanded_a), ("b", prov_b, freq_expanded_b)):
            if expanded_n > 0:
                ambiguities.append(
                    AmbiguityWarning(
                        code="FREQUENCIES_TXT_EXPANDED",
                        severity="info",
                        message=(
                            f"Feed {label_key.upper()} ({prov.label}) expanded {expanded_n} "
                            "scheduled trip instances from frequencies.txt."
                        ),
                        details={"feed": label_key, "expanded_trip_instances": expanded_n},
                    )
                )

        # Warn if either feed has zero active trips on resolved date
        total_trips_a = sum(r["trips"] for r in routes_a.values())
        total_trips_b = sum(r["trips"] for r in routes_b.values())
        if total_trips_a == 0:
            ambiguities.append(
                AmbiguityWarning(
                    code="UNSCHEDULED_DATE_WARNING",
                    severity="warning",
                    message=f"Feed A ({prov_a.label}) has 0 active trips on {date_a.isoformat()}.",
                    details={"feed": "a", "resolved_date": date_a.isoformat()},
                )
            )
        if total_trips_b == 0:
            ambiguities.append(
                AmbiguityWarning(
                    code="UNSCHEDULED_DATE_WARNING",
                    severity="warning",
                    message=f"Feed B ({prov_b.label}) has 0 active trips on {date_b.isoformat()}.",
                    details={"feed": "b", "resolved_date": date_b.isoformat()},
                )
            )

        # Compare routes deterministically
        route_records: list[RouteDiffRecord] = []
        for rid in sorted(set(routes_a) | set(routes_b)):
            ra = routes_a.get(rid)
            rb = routes_b.get(rid)
            if ra is None and rb is not None:
                route_records.append(
                    RouteDiffRecord(
                        route_id=rid,
                        route_short_name=rb["route_short_name"],
                        route_long_name=rb["route_long_name"],
                        route_type=rb["route_type"],
                        status="added",
                        trips_b=rb["trips"],
                        trips_delta=rb["trips"],
                        departures_b=rb["departures"],
                        departures_delta=rb["departures"],
                        avg_headway_min_b=rb["avg_headway_min"],
                        overnight_trips_b=rb["overnight_trips"],
                    )
                )
            elif rb is None and ra is not None:
                route_records.append(
                    RouteDiffRecord(
                        route_id=rid,
                        route_short_name=ra["route_short_name"],
                        route_long_name=ra["route_long_name"],
                        route_type=ra["route_type"],
                        status="removed",
                        trips_a=ra["trips"],
                        trips_delta=-ra["trips"],
                        departures_a=ra["departures"],
                        departures_delta=-ra["departures"],
                        avg_headway_min_a=ra["avg_headway_min"],
                        overnight_trips_a=ra["overnight_trips"],
                    )
                )
            else:
                assert ra is not None and rb is not None
                changed: list[str] = []
                if ra["route_short_name"] != rb["route_short_name"]:
                    changed.append("route_short_name")
                if ra["route_long_name"] != rb["route_long_name"]:
                    changed.append("route_long_name")
                if ra["route_type"] != rb["route_type"]:
                    changed.append("route_type")
                if ra["trips"] != rb["trips"]:
                    changed.append("trips")
                if ra["departures"] != rb["departures"]:
                    changed.append("departures")
                if ra["avg_headway_min"] != rb["avg_headway_min"]:
                    changed.append("avg_headway_min")
                if ra["overnight_trips"] != rb["overnight_trips"]:
                    changed.append("overnight_trips")

                hw_delta = (
                    round(rb["avg_headway_min"] - ra["avg_headway_min"], 2)
                    if ra["avg_headway_min"] is not None and rb["avg_headway_min"] is not None
                    else None
                )
                route_records.append(
                    RouteDiffRecord(
                        route_id=rid,
                        route_short_name=rb["route_short_name"] or ra["route_short_name"],
                        route_long_name=rb["route_long_name"] or ra["route_long_name"],
                        route_type=rb["route_type"] or ra["route_type"],
                        status="changed" if changed else "unchanged",
                        trips_a=ra["trips"],
                        trips_b=rb["trips"],
                        trips_delta=rb["trips"] - ra["trips"],
                        departures_a=ra["departures"],
                        departures_b=rb["departures"],
                        departures_delta=rb["departures"] - ra["departures"],
                        avg_headway_min_a=ra["avg_headway_min"],
                        avg_headway_min_b=rb["avg_headway_min"],
                        avg_headway_delta_min=hw_delta,
                        overnight_trips_a=ra["overnight_trips"],
                        overnight_trips_b=rb["overnight_trips"],
                        changed_fields=changed,
                    )
                )

        # Compare stops deterministically and flag coordinate errors
        stop_records: list[StopDiffRecord] = []
        removed_stops_geo: list[tuple[str, str, float, float]] = []
        added_stops_geo: list[tuple[str, str, float, float]] = []

        for sid in sorted(set(stops_a) | set(stops_b)):
            sa = stops_a.get(sid)
            sb = stops_b.get(sid)

            if sa is not None and not _is_valid_coord(sa["stop_lat"], sa["stop_lon"]):
                ambiguities.append(
                    AmbiguityWarning(
                        code="COORDINATE_OUT_OF_RANGE",
                        severity="warning",
                        message=f"Feed A stop_id={sid!r} has invalid coordinates ({sa['stop_lat']}, {sa['stop_lon']}).",
                        details={"feed": "a", "stop_id": sid, "lat": sa["stop_lat"], "lon": sa["stop_lon"]},
                    )
                )
            if sb is not None and not _is_valid_coord(sb["stop_lat"], sb["stop_lon"]):
                ambiguities.append(
                    AmbiguityWarning(
                        code="COORDINATE_OUT_OF_RANGE",
                        severity="warning",
                        message=f"Feed B stop_id={sid!r} has invalid coordinates ({sb['stop_lat']}, {sb['stop_lon']}).",
                        details={"feed": "b", "stop_id": sid, "lat": sb["stop_lat"], "lon": sb["stop_lon"]},
                    )
                )

            if sa is None and sb is not None:
                if _is_valid_coord(sb["stop_lat"], sb["stop_lon"]):
                    added_stops_geo.append((sid, sb["stop_name"], sb["stop_lat"], sb["stop_lon"]))
                stop_records.append(
                    StopDiffRecord(
                        stop_id=sid,
                        stop_name=sb["stop_name"],
                        stop_lat_b=sb["stop_lat"],
                        stop_lon_b=sb["stop_lon"],
                        status="added",
                        departures_b=sb["departures"],
                        departures_delta=sb["departures"],
                        routes_served_b=sb["routes_served"],
                    )
                )
            elif sb is None and sa is not None:
                if _is_valid_coord(sa["stop_lat"], sa["stop_lon"]):
                    removed_stops_geo.append((sid, sa["stop_name"], sa["stop_lat"], sa["stop_lon"]))
                stop_records.append(
                    StopDiffRecord(
                        stop_id=sid,
                        stop_name=sa["stop_name"],
                        stop_lat_a=sa["stop_lat"],
                        stop_lon_a=sa["stop_lon"],
                        status="removed",
                        departures_a=sa["departures"],
                        departures_delta=-sa["departures"],
                        routes_served_a=sa["routes_served"],
                    )
                )
            else:
                assert sa is not None and sb is not None
                moved_m: float | None = None
                if _is_valid_coord(sa["stop_lat"], sa["stop_lon"]) and _is_valid_coord(sb["stop_lat"], sb["stop_lon"]):
                    moved_m = round(
                        haversine_meters(sa["stop_lat"], sa["stop_lon"], sb["stop_lat"], sb["stop_lon"]),
                        2,
                    )
                changed = []
                if sa["stop_name"] != sb["stop_name"]:
                    changed.append("stop_name")
                if moved_m is not None and moved_m >= cfg.stop_move_threshold_m:
                    changed.append("coordinates")
                if sa["departures"] != sb["departures"]:
                    changed.append("departures")
                if sa["routes_served"] != sb["routes_served"]:
                    changed.append("routes_served")

                stop_records.append(
                    StopDiffRecord(
                        stop_id=sid,
                        stop_name=sb["stop_name"] or sa["stop_name"],
                        stop_lat_a=sa["stop_lat"],
                        stop_lon_a=sa["stop_lon"],
                        stop_lat_b=sb["stop_lat"],
                        stop_lon_b=sb["stop_lon"],
                        moved_meters=moved_m,
                        status="changed" if changed else "unchanged",
                        departures_a=sa["departures"],
                        departures_b=sb["departures"],
                        departures_delta=sb["departures"] - sa["departures"],
                        routes_served_a=sa["routes_served"],
                        routes_served_b=sb["routes_served"],
                        changed_fields=changed,
                    )
                )

        # Explicit Stop-ID churn ambiguity detection (never silently equated!)
        # H1 fix: spatial grid bucketing + nearest match per removed stop + hard warning cap (500)
        max_churn_warnings = 500
        if removed_stops_geo and added_stops_geo and cfg.spatial_churn_threshold_m > 0:
            cell_deg = max(cfg.spatial_churn_threshold_m / 111_000.0, 1e-5)
            grid: dict[tuple[int, int], list[tuple[str, str, float, float]]] = {}
            for item in added_stops_geo:
                gx = int(math.floor(item[2] / cell_deg))
                gy = int(math.floor(item[3] / cell_deg))
                grid.setdefault((gx, gy), []).append(item)

            churn_emitted = 0
            churn_omitted = 0
            for r_id, r_name, r_lat, r_lon in removed_stops_geo:
                gx = int(math.floor(r_lat / cell_deg))
                gy = int(math.floor(r_lon / cell_deg))
                cos_lat = max(math.cos(math.radians(r_lat)), 0.1)
                lon_span = int(math.ceil(1.0 / cos_lat))
                best_match: tuple[float, str, str] | None = None
                for dx in (-1, 0, 1):
                    for dy in range(-lon_span, lon_span + 1):
                        bucket = grid.get((gx + dx, gy + dy))
                        if not bucket:
                            continue
                        for a_id, a_name, a_lat, a_lon in bucket:
                            dist = round(haversine_meters(r_lat, r_lon, a_lat, a_lon), 2)
                            if dist <= cfg.spatial_churn_threshold_m:
                                if best_match is None or (dist, a_id) < (best_match[0], best_match[1]):
                                    best_match = (dist, a_id, a_name)
                if best_match is not None:
                    if churn_emitted < max_churn_warnings:
                        dist, a_id, a_name = best_match
                        ambiguities.append(
                            AmbiguityWarning(
                                code="STOP_ID_CHURN_SUSPECTED",
                                severity="warning",
                                message=(
                                    f"Removed stop {r_id!r} ({r_name}) and added stop {a_id!r} ({a_name}) "
                                    f"are {dist} m apart; kept separate (not silently merged)."
                                ),
                                details={
                                    "removed_stop_id": r_id,
                                    "removed_stop_name": r_name,
                                    "added_stop_id": a_id,
                                    "added_stop_name": a_name,
                                    "distance_meters": dist,
                                },
                            )
                        )
                        churn_emitted += 1
                    else:
                        churn_omitted += 1

            if churn_omitted > 0:
                ambiguities.append(
                    AmbiguityWarning(
                        code="STOP_ID_CHURN_WARNINGS_TRUNCATED",
                        severity="info",
                        message=(
                            f"Additional {churn_omitted} suspected stop-ID churn matches omitted "
                            f"after reaching cap ({max_churn_warnings})."
                        ),
                        details={"omitted_count": churn_omitted, "cap": max_churn_warnings},
                    )
                )

        summary = DiffSummary(
            routes_added=sum(1 for r in route_records if r.status == "added"),
            routes_removed=sum(1 for r in route_records if r.status == "removed"),
            routes_changed=sum(1 for r in route_records if r.status == "changed"),
            routes_unchanged=sum(1 for r in route_records if r.status == "unchanged"),
            stops_added=sum(1 for s in stop_records if s.status == "added"),
            stops_removed=sum(1 for s in stop_records if s.status == "removed"),
            stops_changed=sum(1 for s in stop_records if s.status == "changed"),
            stops_unchanged=sum(1 for s in stop_records if s.status == "unchanged"),
            trips_a=total_trips_a,
            trips_b=total_trips_b,
            trips_delta=total_trips_b - total_trips_a,
            departures_a=sum(r.departures_a for r in route_records),
            departures_b=sum(r.departures_b for r in route_records),
            departures_delta=sum(r.departures_delta for r in route_records),
            overnight_trips_a=sum(r.overnight_trips_a for r in route_records),
            overnight_trips_b=sum(r.overnight_trips_b for r in route_records),
            ambiguity_count=len(ambiguities),
        )

        return DiffReport(
            attribution=attribution,
            parameters=ResolvedParameters(
                resolved_date_a=date_a.isoformat(),
                resolved_date_b=date_b.isoformat(),
                date_resolution_mode=mode,
                time_window_start=cfg.time_window_start,
                time_window_end=cfg.time_window_end,
                stop_move_threshold_m=cfg.stop_move_threshold_m,
                spatial_churn_threshold_m=cfg.spatial_churn_threshold_m,
            ),
            feed_a=prov_a,
            feed_b=prov_b,
            summary=summary,
            ambiguities=ambiguities,
            routes=route_records,
            stops=stop_records,
        )
    finally:
        con.close()
