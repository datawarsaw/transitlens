"""Read-only, bounded GeoQuery MCP server built on TransitLens deterministic core.

Security boundaries:
- Strictly read-only (no filesystem writes, no URL fetching, no arbitrary SQL).
- All GTFS feed paths are resolved strictly within an explicit allowlisted data directory
  (TRANSITLENS_DATA_DIR); path traversal outside the root is rejected.
- All list/GeoJSON tool responses enforce hard upper bounds (max_items <= 200) so tool
  outputs stay bounded and deterministic, always returning provenance and disclaimers.
"""

from __future__ import annotations

import os
from functools import wraps
from pathlib import Path
from typing import Any, Callable, Literal, ParamSpec

from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError

from transitlens.diff import compare_feeds, inspect_feed
from transitlens.export import report_to_stops_geojson
from transitlens.ingest import GTFSSchemaError, ZipSafetyError
from transitlens.models import DiffConfig
from transitlens.shapes import build_routes_diff_geojson

MAX_RESPONSE_ITEMS = 200
MAX_ROUTE_SHAPE_ITEMS = 50


def _validate_bbox(bbox: list[float] | None) -> tuple[float, float, float, float] | None:
    """Validate [min_lon, min_lat, max_lon, max_lat] in WGS84 degrees."""
    if bbox is None:
        return None
    if len(bbox) != 4:
        raise ValueError("bbox must be a 4-element list: [min_lon, min_lat, max_lon, max_lat]")
    min_lon, min_lat, max_lon, max_lat = (float(x) for x in bbox)
    if not (-180.0 <= min_lon <= max_lon <= 180.0 and -90.0 <= min_lat <= max_lat <= 90.0):
        raise ValueError("Invalid WGS84 bbox coordinates; expected min_lon<=max_lon in [-180,180] and min_lat<=max_lat in [-90,90]")
    return min_lon, min_lat, max_lon, max_lat


class PathSecurityError(ValueError):
    """Raised when a requested feed path escapes the allowlisted data root."""


def _truncate_strings(obj: Any, max_len: int = 256) -> Any:
    """Bound feed text even when nested in provenance or GeoJSON properties."""
    if isinstance(obj, str) and len(obj) > max_len:
        return obj[:max_len] + "…"
    if isinstance(obj, dict):
        # Preserve feature identity and avoid copying large numeric coordinate arrays.
        result = {}
        for key, value in obj.items():
            if key == "feed_info" and isinstance(value, dict):
                result[key] = {k: _truncate_strings(v, max_len) for k, v in value.items()}
            elif key in {"id", "route_id", "stop_id", "coordinates"}:
                result[key] = value
            else:
                result[key] = _truncate_strings(value, max_len)
        return result
    if isinstance(obj, list):
        return [_truncate_strings(value, max_len) for value in obj]
    return obj


P = ParamSpec("P")


def _safe_tool(func: Callable[P, dict[str, Any]]) -> Callable[P, dict[str, Any]]:
    """Keep local paths, archive contents and raw validation errors out of MCP errors."""
    @wraps(func)
    def wrapped(*args: P.args, **kwargs: P.kwargs) -> dict[str, Any]:
        try:
            return _truncate_strings(func(*args, **kwargs))
        except PathSecurityError:
            raise ToolError("Use a plain .zip filename in the configured data directory.") from None
        except FileNotFoundError:
            raise ToolError("GTFS feed not found.") from None
        except ZipSafetyError:
            raise ToolError("GTFS archive failed ZIP safety checks.") from None
        except GTFSSchemaError:
            raise ToolError("Invalid GTFS schema. Check required files and columns.") from None
        except ValueError:
            raise ToolError("Invalid tool arguments or GTFS data.") from None

    return wrapped


def resolve_safe_feed_path(feed_name: str, data_dir: Path) -> Path:
    """Resolve a single-segment .zip filename strictly inside data_dir.

    Validates text BEFORE any filesystem/resolve() call so Windows UNC paths
    (e.g. \\\\host\\share\\x.zip) can never trigger outbound SMB/NTLM requests.
    """
    if (
        not feed_name
        or "\x00" in feed_name
        or "://" in feed_name
        or "/" in feed_name
        or "\\" in feed_name
        or ":" in feed_name
        or feed_name in (".", "..")
        or not feed_name.lower().endswith(".zip")
    ):
        raise PathSecurityError(
            "Only plain top-level .zip filenames inside the allowlisted data directory are permitted."
        )
    root = data_dir.resolve()
    candidate = (root / feed_name).resolve()
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise PathSecurityError(f"Path traversal outside allowlisted data directory rejected: {feed_name!r}") from exc
    if not candidate.exists() or not candidate.is_file():
        raise FileNotFoundError(f"GTFS feed not found inside data directory: {feed_name!r}")
    return candidate


def create_server(data_dir: str | Path | None = None) -> MCPServer:
    """Create a configured, read-only GeoQuery MCP server."""
    root = Path(data_dir or os.environ.get("TRANSITLENS_DATA_DIR", ".")).resolve()
    mcp = MCPServer("geoquery-mcp")

    @mcp.tool()
    @_safe_tool
    def list_available_feeds() -> dict[str, Any]:
        """List .zip GTFS feeds available inside the allowlisted read-only data directory."""
        feeds = sorted(p.name for p in root.glob("*.zip") if p.is_file())
        return {
            "data_dir_configured": True,
            "feed_count": len(feeds),
            "feeds": feeds[:MAX_RESPONSE_ITEMS],
        }

    @mcp.tool()
    @_safe_tool
    def inspect_gtfs_feed(feed_name: str) -> dict[str, Any]:
        """Inspect a single GTFS Schedule ZIP and return deterministic counts and provenance."""
        path = resolve_safe_feed_path(feed_name, root)
        inspection = inspect_feed(path)
        return inspection.model_dump(mode="json")

    @mcp.tool()
    @_safe_tool
    def diff_gtfs_summary(
        feed_a: str,
        feed_b: str,
        service_date: str | None = None,
        day_type: Literal["weekday", "saturday", "sunday"] | None = None,
        time_window_start: str | None = None,
        time_window_end: str | None = None,
    ) -> dict[str, Any]:
        """Compare two GTFS ZIP versions and return deterministic summary, provenance, and ambiguities."""
        path_a = resolve_safe_feed_path(feed_a, root)
        path_b = resolve_safe_feed_path(feed_b, root)
        cfg = DiffConfig(
            service_date=service_date,
            day_type=day_type or ("weekday" if not service_date else None),
            time_window_start=time_window_start,
            time_window_end=time_window_end,
        )
        report = compare_feeds(path_a, path_b, config=cfg)
        return {
            "schema_version": report.schema_version,
            "metric_disclaimer": report.metric_disclaimer,
            "parameters": report.parameters.model_dump(mode="json"),
            "feed_a": report.feed_a.model_dump(mode="json"),
            "feed_b": report.feed_b.model_dump(mode="json"),
            "summary": report.summary.model_dump(mode="json"),
            "ambiguities": [a.model_dump(mode="json") for a in report.ambiguities[:MAX_RESPONSE_ITEMS]],
            "ambiguities_truncated": len(report.ambiguities) > MAX_RESPONSE_ITEMS,
        }

    @mcp.tool()
    @_safe_tool
    def query_route_changes(
        feed_a: str,
        feed_b: str,
        service_date: str | None = None,
        day_type: Literal["weekday", "saturday", "sunday"] | None = None,
        status_filter: Literal["all", "added", "removed", "changed", "unchanged"] = "all",
        limit: int = 50,
    ) -> dict[str, Any]:
        """Return bounded, sorted route-level scheduled service changes with provenance."""
        bounded_limit = max(1, min(limit, MAX_RESPONSE_ITEMS))
        path_a = resolve_safe_feed_path(feed_a, root)
        path_b = resolve_safe_feed_path(feed_b, root)
        cfg = DiffConfig(
            service_date=service_date,
            day_type=day_type or ("weekday" if not service_date else None),
        )
        report = compare_feeds(path_a, path_b, config=cfg)
        items = report.routes
        if status_filter != "all":
            items = [r for r in items if r.status == status_filter]
        items = sorted(items, key=lambda r: (-abs(r.trips_delta), r.route_id))
        return {
            "metric_disclaimer": report.metric_disclaimer,
            "parameters": report.parameters.model_dump(mode="json"),
            "feed_a_sha256": report.feed_a.sha256,
            "feed_b_sha256": report.feed_b.sha256,
            "total_matching": len(items),
            "returned": min(len(items), bounded_limit),
            "routes": [r.model_dump(mode="json") for r in items[:bounded_limit]],
        }

    @mcp.tool()
    @_safe_tool
    def query_stop_changes(
        feed_a: str,
        feed_b: str,
        service_date: str | None = None,
        day_type: Literal["weekday", "saturday", "sunday"] | None = None,
        status_filter: Literal["all", "added", "removed", "changed", "unchanged"] = "all",
        bbox: list[float] | None = None,
        limit: int = 50,
    ) -> dict[str, Any]:
        """Return bounded, sorted stop-level scheduled service changes with optional WGS84 bbox filter."""
        bounded_limit = max(1, min(limit, MAX_RESPONSE_ITEMS))
        parsed_bbox = _validate_bbox(bbox)
        path_a = resolve_safe_feed_path(feed_a, root)
        path_b = resolve_safe_feed_path(feed_b, root)
        cfg = DiffConfig(
            service_date=service_date,
            day_type=day_type or ("weekday" if not service_date else None),
        )
        report = compare_feeds(path_a, path_b, config=cfg)
        items = report.stops
        if status_filter != "all":
            items = [s for s in items if s.status == status_filter]
        if parsed_bbox is not None:
            min_lon, min_lat, max_lon, max_lat = parsed_bbox
            filtered = []
            for s in items:
                lat = s.stop_lat_b if s.stop_lat_b is not None else s.stop_lat_a
                lon = s.stop_lon_b if s.stop_lon_b is not None else s.stop_lon_a
                if lat is not None and lon is not None and min_lon <= lon <= max_lon and min_lat <= lat <= max_lat:
                    filtered.append(s)
            items = filtered
        items = sorted(items, key=lambda s: (-abs(s.departures_delta), s.stop_id))
        return {
            "metric_disclaimer": report.metric_disclaimer,
            "parameters": report.parameters.model_dump(mode="json"),
            "bbox": list(parsed_bbox) if parsed_bbox else None,
            "feed_a_sha256": report.feed_a.sha256,
            "feed_b_sha256": report.feed_b.sha256,
            "total_matching": len(items),
            "returned": min(len(items), bounded_limit),
            "stops": [s.model_dump(mode="json") for s in items[:bounded_limit]],
        }

    @mcp.tool()
    @_safe_tool
    def get_stop_changes_geojson(
        feed_a: str,
        feed_b: str,
        service_date: str | None = None,
        day_type: Literal["weekday", "saturday", "sunday"] | None = None,
        bbox: list[float] | None = None,
        limit: int = 100,
    ) -> dict[str, Any]:
        """Return bounded RFC 7946 GeoJSON of added, removed, or changed stops (optional WGS84 bbox)."""
        bounded_limit = max(1, min(limit, MAX_RESPONSE_ITEMS))
        parsed_bbox = _validate_bbox(bbox)
        path_a = resolve_safe_feed_path(feed_a, root)
        path_b = resolve_safe_feed_path(feed_b, root)
        cfg = DiffConfig(
            service_date=service_date,
            day_type=day_type or ("weekday" if not service_date else None),
        )
        report = compare_feeds(path_a, path_b, config=cfg)
        fc = report_to_stops_geojson(report, include_unchanged=False)
        if parsed_bbox is not None:
            min_lon, min_lat, max_lon, max_lat = parsed_bbox
            fc["features"] = [
                f
                for f in fc["features"]
                if min_lon <= f["geometry"]["coordinates"][0] <= max_lon
                and min_lat <= f["geometry"]["coordinates"][1] <= max_lat
            ]
        total = len(fc["features"])
        fc["features"] = fc["features"][:bounded_limit]
        fc["metadata"]["feature_count"] = len(fc["features"])
        fc["metadata"]["bbox"] = list(parsed_bbox) if parsed_bbox else None
        fc["metadata"]["total_matching_features"] = total
        fc["metadata"]["truncated"] = total > bounded_limit
        return fc

    @mcp.tool()
    @_safe_tool
    def get_route_shapes_geojson(
        feed_a: str,
        feed_b: str,
        service_date: str | None = None,
        day_type: Literal["weekday", "saturday", "sunday"] | None = None,
        status_filter: Literal["changed_only", "all", "added", "removed", "changed"] = "changed_only",
        limit: int = 25,
    ) -> dict[str, Any]:
        """Return bounded LineString GeoJSON for schedule changes and shapes.txt geometry deviations (>= 25m), including added or removed shapes."""
        bounded_limit = max(1, min(limit, MAX_ROUTE_SHAPE_ITEMS))
        path_a = resolve_safe_feed_path(feed_a, root)
        path_b = resolve_safe_feed_path(feed_b, root)
        cfg = DiffConfig(
            service_date=service_date,
            day_type=day_type or ("weekday" if not service_date else None),
        )
        report = compare_feeds(path_a, path_b, config=cfg)
        return build_routes_diff_geojson(
            path_a,
            path_b,
            report,
            status_filter=status_filter,
            max_routes=bounded_limit,
        )

    return mcp


def main() -> None:
    server = create_server()
    server.run()


if __name__ == "__main__":
    main()
