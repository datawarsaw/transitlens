"""Deterministic JSON, CSV, RFC 7946 GeoJSON, and map-ready HTML exporters."""

from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Any

from transitlens.models import DiffReport
from transitlens.web_report import render_interactive_report

_CSV_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


def _sanitize_csv_cell(value: str, enabled: bool = True) -> str:
    """Prefix spreadsheet-formula-prone text cells with a single quote (CSV injection guard)."""
    if enabled and value and value[0] in _CSV_FORMULA_PREFIXES:
        return "'" + value
    return value


def report_to_json(report: DiffReport) -> str:
    """Serialize DiffReport to canonical, reproducible JSON."""
    return json.dumps(report.model_dump(mode="json"), indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def report_to_stops_geojson(
    report: DiffReport,
    include_unchanged: bool = False,
) -> dict[str, Any]:
    """Build an RFC 7946 GeoJSON FeatureCollection of stop changes (WGS84 [lon, lat])."""
    features: list[dict[str, Any]] = []
    for s in report.stops:
        if not include_unchanged and s.status == "unchanged":
            continue
        lat = s.stop_lat_b if s.stop_lat_b is not None else s.stop_lat_a
        lon = s.stop_lon_b if s.stop_lon_b is not None else s.stop_lon_a
        if lat is None or lon is None or not (-90.0 <= lat <= 90.0 and -180.0 <= lon <= 180.0):
            continue
        features.append(
            {
                "type": "Feature",
                "id": s.stop_id,
                "geometry": {
                    "type": "Point",
                    "coordinates": [lon, lat],  # RFC 7946: [longitude, latitude]
                },
                "properties": {
                    "stop_id": s.stop_id,
                    "stop_name": s.stop_name,
                    "status": s.status,
                    "departures_a": s.departures_a,
                    "departures_b": s.departures_b,
                    "departures_delta": s.departures_delta,
                    "routes_served_a": s.routes_served_a,
                    "routes_served_b": s.routes_served_b,
                    "moved_meters": s.moved_meters,
                    "changed_fields": s.changed_fields,
                },
            }
        )

    publishers = {
        k: {
            "name": prov.feed_info.get("feed_publisher_name", ""),
            "url": prov.feed_info.get("feed_publisher_url", ""),
        }
        for k, prov in (("feed_a", report.feed_a), ("feed_b", report.feed_b))
        if prov.feed_info.get("feed_publisher_name") or prov.feed_info.get("feed_publisher_url")
    }
    return {
        "type": "FeatureCollection",
        "metadata": {
            "schema_version": report.schema_version,
            "generated_by": report.generated_by,
            "metric_disclaimer": report.metric_disclaimer,
            "attribution": report.attribution,
            "publishers": publishers,
            "parameters": report.parameters.model_dump(mode="json"),
            "feed_a_sha256": report.feed_a.sha256,
            "feed_b_sha256": report.feed_b.sha256,
            "feature_count": len(features),
        },
        "features": features,
    }


def write_diff_bundle(
    report: DiffReport,
    out_dir: str | Path,
    include_unchanged_geojson: bool = False,
    routes_geojson: dict[str, Any] | None = None,
    sanitize_csv: bool = True,
) -> dict[str, Path]:
    """Write JSON report, routes CSV, stops CSV, GeoJSON, and standalone HTML summary.

    When ``sanitize_csv`` is True (default), text columns that could be interpreted as
    spreadsheet formulas are prefixed with a single quote; numeric columns are untouched.
    """
    dest = Path(out_dir)
    dest.mkdir(parents=True, exist_ok=True)

    json_path = dest / "diff_report.json"
    json_path.write_text(report_to_json(report), encoding="utf-8")

    routes_csv = dest / "routes_diff.csv"
    with routes_csv.open("w", encoding="utf-8", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(
            [
                "route_id",
                "route_short_name",
                "route_long_name",
                "route_type",
                "status",
                "trips_a",
                "trips_b",
                "trips_delta",
                "departures_a",
                "departures_b",
                "departures_delta",
                "avg_headway_min_a",
                "avg_headway_min_b",
                "avg_headway_delta_min",
                "overnight_trips_a",
                "overnight_trips_b",
                "changed_fields",
            ]
        )
        for r in report.routes:
            writer.writerow(
                [
                    _sanitize_csv_cell(r.route_id, sanitize_csv),
                    _sanitize_csv_cell(r.route_short_name, sanitize_csv),
                    _sanitize_csv_cell(r.route_long_name, sanitize_csv),
                    _sanitize_csv_cell(r.route_type, sanitize_csv),
                    r.status,
                    r.trips_a,
                    r.trips_b,
                    r.trips_delta,
                    r.departures_a,
                    r.departures_b,
                    r.departures_delta,
                    r.avg_headway_min_a if r.avg_headway_min_a is not None else "",
                    r.avg_headway_min_b if r.avg_headway_min_b is not None else "",
                    r.avg_headway_delta_min if r.avg_headway_delta_min is not None else "",
                    r.overnight_trips_a,
                    r.overnight_trips_b,
                    ";".join(r.changed_fields),
                ]
            )

    stops_csv = dest / "stops_diff.csv"
    with stops_csv.open("w", encoding="utf-8", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(
            [
                "stop_id",
                "stop_name",
                "status",
                "stop_lat_a",
                "stop_lon_a",
                "stop_lat_b",
                "stop_lon_b",
                "moved_meters",
                "departures_a",
                "departures_b",
                "departures_delta",
                "routes_served_a",
                "routes_served_b",
                "changed_fields",
            ]
        )
        for s in report.stops:
            writer.writerow(
                [
                    _sanitize_csv_cell(s.stop_id, sanitize_csv),
                    _sanitize_csv_cell(s.stop_name, sanitize_csv),
                    s.status,
                    s.stop_lat_a if s.stop_lat_a is not None else "",
                    s.stop_lon_a if s.stop_lon_a is not None else "",
                    s.stop_lat_b if s.stop_lat_b is not None else "",
                    s.stop_lon_b if s.stop_lon_b is not None else "",
                    s.moved_meters if s.moved_meters is not None else "",
                    s.departures_a,
                    s.departures_b,
                    s.departures_delta,
                    s.routes_served_a,
                    s.routes_served_b,
                    ";".join(s.changed_fields),
                ]
            )

    geojson = report_to_stops_geojson(report, include_unchanged=include_unchanged_geojson)
    geojson_path = dest / "stops_diff.geojson"
    geojson_path.write_text(
        json.dumps(geojson, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )

    out_files: dict[str, Path] = {
        "json": json_path,
        "routes_csv": routes_csv,
        "stops_csv": stops_csv,
        "geojson": geojson_path,
    }
    if routes_geojson is not None:
        routes_geo_path = dest / "routes_diff.geojson"
        routes_geo_path.write_text(
            json.dumps(routes_geojson, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
            encoding="utf-8",
        )
        out_files["routes_geojson"] = routes_geo_path

    html_path = dest / "report.html"
    html_content = render_interactive_report(report, geojson, routes_geojson=routes_geojson)
    html_path.write_text(html_content, encoding="utf-8")
    out_files["html"] = html_path
    return out_files

