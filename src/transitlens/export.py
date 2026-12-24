"""Deterministic JSON, CSV, RFC 7946 GeoJSON, and map-ready HTML exporters."""

from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Any

from transitlens.models import DiffReport
from transitlens.web_report import render_interactive_report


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
) -> dict[str, Path]:
    """Write JSON report, routes CSV, stops CSV, GeoJSON, and standalone HTML summary."""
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
                    r.route_id,
                    r.route_short_name,
                    r.route_long_name,
                    r.route_type,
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
                    s.stop_id,
                    s.stop_name,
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


def _render_html_report(report: DiffReport, geojson: dict[str, Any]) -> str:
    s = report.summary
    changed_routes = [r for r in report.routes if r.status != "unchanged"]
    changed_routes.sort(key=lambda r: (-abs(r.trips_delta), r.route_id))
    top_routes_html = "\n".join(
        f"<tr><td>{html.escape(r.route_id)}</td><td>{html.escape(r.route_short_name)}</td>"
        f"<td><span class='badge {r.status}'>{r.status}</span></td>"
        f"<td>{r.trips_a}</td><td>{r.trips_b}</td><td>{r.trips_delta:+d}</td>"
        f"<td>{r.departures_delta:+d}</td></tr>"
        for r in changed_routes[:50]
    )
    amb_html = "\n".join(
        f"<li><strong>{html.escape(a.code)}</strong>: {html.escape(a.message)}</li>"
        for a in report.ambiguities[:50]
    ) or "<li>None detected.</li>"

    geojson_inline = json.dumps(geojson, ensure_ascii=False).replace("</", "<\\/")
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>TransitLens Diff Report — {html.escape(report.feed_a.label)} vs {html.escape(report.feed_b.label)}</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  body {{ font-family: system-ui, -apple-system, sans-serif; margin: 24px; color: #1e293b; max-width: 1120px; }}
  h1, h2 {{ margin-bottom: 8px; }}
  .meta {{ font-size: 0.9rem; color: #475569; margin-bottom: 16px; }}
  .disclaimer {{ background: #f8fafc; border-left: 4px solid #0284c7; padding: 10px 14px; margin: 14px 0; font-size: 0.9rem; }}
  .grid {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; margin: 16px 0; }}
  .card {{ border: 1px solid #cbd5e1; border-radius: 8px; padding: 12px; background: #fff; }}
  .card .k {{ font-size: 0.8rem; color: #64748b; text-transform: uppercase; }}
  .card .v {{ font-size: 1.4rem; font-weight: 700; margin-top: 4px; }}
  table {{ width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 0.9rem; }}
  th, td {{ border-bottom: 1px solid #e2e8f0; padding: 8px; text-align: left; }}
  th {{ background: #f1f5f9; }}
  .badge {{ padding: 2px 6px; border-radius: 4px; font-size: 0.78rem; font-weight: 600; }}
  .added {{ background: #dcfce7; color: #166534; }}
  .removed {{ background: #fee2e2; color: #991b1b; }}
  .changed {{ background: #fef3c7; color: #92400e; }}
  #map-canvas {{ width: 100%; height: 340px; border: 1px solid #cbd5e1; border-radius: 8px; background: #f8fafc; }}
</style>
</head>
<body>
<h1>TransitLens Scheduled Service Diff</h1>
<div class="meta">
  <strong>Feed A:</strong> {html.escape(report.feed_a.label)} (<code>{report.feed_a.sha256[:12]}</code>, date {html.escape(report.parameters.resolved_date_a)}) &nbsp;|&nbsp;
  <strong>Feed B:</strong> {html.escape(report.feed_b.label)} (<code>{report.feed_b.sha256[:12]}</code>, date {html.escape(report.parameters.resolved_date_b)})
</div>
<div class="disclaimer">{html.escape(report.metric_disclaimer)}</div>
<div class="grid">
  <div class="card"><div class="k">Routes (+/-/~)</div><div class="v">+{s.routes_added} / -{s.routes_removed} / ~{s.routes_changed}</div></div>
  <div class="card"><div class="k">Stops (+/-/~)</div><div class="v">+{s.stops_added} / -{s.stops_removed} / ~{s.stops_changed}</div></div>
  <div class="card"><div class="k">Scheduled Trips Delta</div><div class="v">{s.trips_delta:+d} ({s.trips_a} &rarr; {s.trips_b})</div></div>
  <div class="card"><div class="k">Stop Departures Delta</div><div class="v">{s.departures_delta:+d}</div></div>
  <div class="card"><div class="k">Ambiguity Warnings</div><div class="v">{s.ambiguity_count}</div></div>
</div>
<h2>Changed Stops Spatial Preview (Offline Canvas)</h2>
<canvas id="map-canvas" width="1040" height="340"></canvas>
<h2>Top Changed Routes (up to 50)</h2>
<table>
  <thead><tr><th>Route ID</th><th>Short Name</th><th>Status</th><th>Trips A</th><th>Trips B</th><th>Trips Delta</th><th>Departures Delta</th></tr></thead>
  <tbody>{top_routes_html or '<tr><td colspan="7">No route changes detected.</td></tr>'}</tbody>
</table>
<h2>Ambiguities &amp; Caveats</h2>
<ul>{amb_html}</ul>
<script>
const fc = {geojson_inline};
const canvas = document.getElementById('map-canvas');
const ctx = canvas.getContext('2d');
const pts = (fc.features || []).map(f => ({{
  lon: f.geometry.coordinates[0],
  lat: f.geometry.coordinates[1],
  status: f.properties.status
}}));
if (pts.length === 0) {{
  ctx.fillStyle = '#64748b';
  ctx.font = '14px system-ui';
  ctx.fillText('No changed stop geometries to plot.', 20, 40);
}} else {{
  const lons = pts.map(p => p.lon), lats = pts.map(p => p.lat);
  const minX = Math.min(...lons), maxX = Math.max(...lons);
  const minY = Math.min(...lats), maxY = Math.max(...lats);
  const pad = 28;
  const spanX = Math.max(maxX - minX, 0.001);
  const spanY = Math.max(maxY - minY, 0.001);
  const colors = {{ added: '#16a34a', removed: '#dc2626', changed: '#d97706', unchanged: '#94a3b8' }};
  for (const p of pts) {{
    const x = pad + ((p.lon - minX) / spanX) * (canvas.width - 2 * pad);
    const y = canvas.height - pad - ((p.lat - minY) / spanY) * (canvas.height - 2 * pad);
    ctx.fillStyle = colors[p.status] || '#334155';
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();
  }}
}}
</script>
</body>
</html>
"""
