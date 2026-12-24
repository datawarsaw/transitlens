"""Deterministic GTFS shapes.txt LineString GeoJSON extraction for changed routes."""

from __future__ import annotations

import tempfile
from pathlib import Path
from typing import Any

import duckdb

from transitlens.diff import haversine_meters
from transitlens.ingest import ZipLimits, configure_duckdb_connection, safe_extract_gtfs_zip
from transitlens.models import DiffReport

MAX_POINTS_PER_SHAPE = 500


def _decimate_coords(coords: list[list[float]], max_points: int) -> tuple[list[list[float]], bool]:
    """Deterministically cap LineString vertices while preserving start and end points."""
    n = len(coords)
    if n <= max_points or max_points < 2:
        return coords, False
    step = (n - 1) / (max_points - 1)
    indices = sorted({round(i * step) for i in range(max_points - 1)} | {n - 1})
    return [coords[i] for i in indices], True


def _extract_feed_route_lines(
    zip_path: Path,
    target_route_ids: set[str],
    limits: ZipLimits | None = None,
) -> dict[str, list[list[float]]]:
    """Extract one representative shape LineString ([lon, lat]...) per route_id."""
    if not target_route_ids:
        return {}
    con = duckdb.connect(":memory:")
    configure_duckdb_connection(con)
    try:
        with tempfile.TemporaryDirectory(prefix="transitlens_shapes_") as tmp:
            _, files = safe_extract_gtfs_zip(zip_path, Path(tmp), limits=limits)
            if "shapes.txt" not in files:
                return {}
            trips_sql = str(files["trips.txt"]).replace("'", "''")
            shapes_sql = str(files["shapes.txt"]).replace("'", "''")

            con.execute(
                f"""
                CREATE TABLE trips_raw AS
                SELECT * FROM read_csv('{trips_sql}', header=true, all_varchar=true, null_padding=true, strict_mode=false)
                """
            )
            cols = {r[0] for r in con.execute("DESCRIBE trips_raw").fetchall()}
            if "shape_id" not in cols or "route_id" not in cols:
                return {}

            con.execute("CREATE TABLE target_routes (route_id VARCHAR)")
            con.executemany("INSERT INTO target_routes VALUES (?)", [(r,) for r in sorted(target_route_ids)])

            # Pick deterministic representative shape_id (most trips, tie-break alphabetically) per route_id
            rep_rows = con.execute(
                """
                WITH counts AS (
                    SELECT trim(t.route_id) AS route_id, trim(t.shape_id) AS shape_id, COUNT(*) AS n
                    FROM trips_raw t
                    INNER JOIN target_routes tr ON trim(t.route_id) = tr.route_id
                    WHERE trim(COALESCE(t.shape_id, '')) <> ''
                    GROUP BY 1, 2
                ),
                ranked AS (
                    SELECT route_id, shape_id,
                           ROW_NUMBER() OVER (PARTITION BY route_id ORDER BY n DESC, shape_id ASC) AS rn
                    FROM counts
                )
                SELECT route_id, shape_id FROM ranked WHERE rn = 1
                """
            ).fetchall()
            if not rep_rows:
                return {}

            route_to_shape = {r: s for r, s in rep_rows}
            needed_shapes = sorted(set(route_to_shape.values()))
            con.execute("CREATE TABLE needed_shapes (shape_id VARCHAR)")
            con.executemany("INSERT INTO needed_shapes VALUES (?)", [(s,) for s in needed_shapes])

            con.execute(
                f"""
                CREATE TABLE shapes_raw AS
                SELECT * FROM read_csv('{shapes_sql}', header=true, all_varchar=true, null_padding=true, strict_mode=false)
                """
            )
            pts = con.execute(
                """
                SELECT
                    trim(s.shape_id) AS shape_id,
                    TRY_CAST(trim(s.shape_pt_sequence) AS INTEGER) AS seq,
                    TRY_CAST(trim(s.shape_pt_lon) AS DOUBLE) AS lon,
                    TRY_CAST(trim(s.shape_pt_lat) AS DOUBLE) AS lat
                FROM shapes_raw s
                INNER JOIN needed_shapes ns ON trim(s.shape_id) = ns.shape_id
                WHERE TRY_CAST(trim(s.shape_pt_lat) AS DOUBLE) BETWEEN -90 AND 90
                  AND TRY_CAST(trim(s.shape_pt_lon) AS DOUBLE) BETWEEN -180 AND 180
                ORDER BY 1, 2, 3, 4
                """
            ).fetchall()

            shape_coords: dict[str, list[list[float]]] = {}
            for sid, _seq, lon, lat in pts:
                if lon is None or lat is None:
                    continue
                shape_coords.setdefault(sid, []).append([round(float(lon), 6), round(float(lat), 6)])

            result: dict[str, list[list[float]]] = {}
            for rid, sid in route_to_shape.items():
                coords = shape_coords.get(sid, [])
                if len(coords) >= 2:
                    result[rid] = coords
            return result
    finally:
        con.close()


def _max_deviation_m(a: list[list[float]], b: list[list[float]]) -> float:
    """Symmetric maximum nearest-vertex distance on sampled [lon, lat] lines."""
    if a == b:
        return 0.0
    maximum = 0.0
    for source, target in ((a, b), (b, a)):
        shared = set(map(tuple, target))
        for lon, lat in source:
            if (lon, lat) in shared:
                continue
            nearest = float("inf")
            for other_lon, other_lat in target:
                nearest = min(nearest, haversine_meters(lat, lon, other_lat, other_lon))
                if nearest <= maximum:
                    break
            maximum = max(maximum, nearest)
    return round(maximum, 1)


def build_routes_diff_geojson(
    feed_a_zip: str | Path,
    feed_b_zip: str | Path,
    report: DiffReport,
    status_filter: str = "changed_only",
    max_routes: int = 200,
    max_points_per_shape: int = MAX_POINTS_PER_SHAPE,
    limits: ZipLimits | None = None,
    include_geometry_only_changes: bool = True,
    geometry_threshold_m: float = 25.0,
) -> dict[str, Any]:
    """Build RFC 7946 LineString GeoJSON for routes using representative GTFS shapes.txt geometries."""
    max_points_per_shape = max(2, min(max_points_per_shape, MAX_POINTS_PER_SHAPE))
    if status_filter == "changed_only":
        candidates = [r for r in report.routes if include_geometry_only_changes or r.status != "unchanged"]
    elif status_filter == "all":
        candidates = list(report.routes)
    else:
        candidates = [r for r in report.routes if r.status == status_filter]

    candidates.sort(key=lambda r: (-abs(r.trips_delta), r.route_id))
    need_b = {r.route_id for r in candidates if r.status != "removed"}
    need_a = {r.route_id for r in candidates if r.status != "added"}

    lines_b = _extract_feed_route_lines(Path(feed_b_zip), need_b, limits=limits)
    lines_a = _extract_feed_route_lines(Path(feed_a_zip), need_a, limits=limits)

    features: list[dict[str, Any]] = []
    any_decimated = False
    total_matching = 0
    for r in candidates:
        a, cut_a = _decimate_coords(lines_a.get(r.route_id, []), max_points_per_shape)
        b, cut_b = _decimate_coords(lines_b.get(r.route_id, []), max_points_per_shape)
        coords = b or a
        deviation = _max_deviation_m(a, b) if a and b else None
        geometry_changed = deviation >= geometry_threshold_m if deviation is not None else bool(coords)
        schedule_changed = r.status != "unchanged"
        if status_filter == "changed_only" and not (schedule_changed or geometry_changed):
            continue
        total_matching += 1
        if not coords or len(features) >= max_routes:
            continue
        if geometry_changed:
            reason = "schedule_and_geometry" if schedule_changed else "geometry_only"
        else:
            reason = "schedule_only" if schedule_changed else None
        any_decimated |= cut_a or cut_b
        features.append(
            {
                "type": "Feature",
                "id": r.route_id,
                "geometry": {
                    "type": "LineString",
                    "coordinates": coords,
                },
                "properties": {
                    "route_id": r.route_id,
                    "route_short_name": r.route_short_name,
                    "route_long_name": r.route_long_name,
                    "route_type": r.route_type,
                    "status": r.status,
                    "geometry_changed": geometry_changed,
                    "max_deviation_m": deviation,
                    "change_reason": reason,
                    "trips_a": r.trips_a,
                    "trips_b": r.trips_b,
                    "trips_delta": r.trips_delta,
                    "departures_delta": r.departures_delta,
                    "avg_headway_delta_min": r.avg_headway_delta_min,
                },
            }
        )

    return {
        "type": "FeatureCollection",
        "metadata": {
            "schema_version": report.schema_version,
            "generated_by": report.generated_by,
            "metric_disclaimer": report.metric_disclaimer,
            "attribution": report.attribution,
            "parameters": report.parameters.model_dump(mode="json"),
            "feed_a_sha256": report.feed_a.sha256,
            "feed_b_sha256": report.feed_b.sha256,
            "feature_count": len(features),
            "total_matching_routes": total_matching,
            "truncated": total_matching > max_routes,
            "points_decimated": any_decimated,
            "max_points_per_shape": max_points_per_shape,
        },
        "features": features,
    }
