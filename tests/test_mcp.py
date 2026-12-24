"""Tests for the read-only, bounded GeoQuery MCP server."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from geoquery_mcp.server import PathSecurityError, create_server, resolve_safe_feed_path
from tests.conftest import base_synthetic_feed, write_gtfs_zip


def test_path_security_blocks_traversal_and_urls(tmp_path: Path) -> None:
    write_gtfs_zip(tmp_path / "ok.zip", base_synthetic_feed())
    assert resolve_safe_feed_path("ok.zip", tmp_path) == (tmp_path / "ok.zip").resolve()

    with pytest.raises(PathSecurityError):
        resolve_safe_feed_path("../outside.zip", tmp_path)

    with pytest.raises(PathSecurityError):
        resolve_safe_feed_path("https://example.com/feed.zip", tmp_path)

    with pytest.raises(PathSecurityError):
        resolve_safe_feed_path("/etc/passwd", tmp_path)

    # H2 regression: Windows UNC path must be rejected before any Path.resolve() filesystem call
    with pytest.raises(PathSecurityError):
        resolve_safe_feed_path(r"\\attacker.invalid\share\feed.zip", tmp_path)

    with pytest.raises(PathSecurityError):
        resolve_safe_feed_path("sub/ok.zip", tmp_path)


def test_mcp_tools_deterministic_and_bounded(tmp_path: Path) -> None:
    write_gtfs_zip(tmp_path / "feed_v1.zip", base_synthetic_feed())
    f2 = base_synthetic_feed()
    f2["routes.txt"] += "R9,AG1,99,Extra Line,3\n"
    f2["stops.txt"] += "S9,New Stop,60.1800,24.9600\n"
    write_gtfs_zip(tmp_path / "feed_v2.zip", f2)

    server = create_server(data_dir=tmp_path)

    async def _run() -> None:
        tools = await server.list_tools()
        tool_names = {t.name for t in tools}
        assert {
            "list_available_feeds",
            "inspect_gtfs_feed",
            "diff_gtfs_summary",
            "query_route_changes",
            "query_stop_changes",
            "get_stop_changes_geojson",
            "get_route_shapes_geojson",
        }.issubset(tool_names)

        def _unwrap(res: object) -> dict:
            if hasattr(res, "structured_content") and res.structured_content is not None:
                return res.structured_content
            content = getattr(res, "content", res)
            return json.loads(content[0].text)

        # list_available_feeds
        res_list = await server.call_tool("list_available_feeds", {})
        payload_list = _unwrap(res_list)
        assert payload_list["feeds"] == ["feed_v1.zip", "feed_v2.zip"]

        # diff_gtfs_summary
        res_diff = await server.call_tool(
            "diff_gtfs_summary",
            {"feed_a": "feed_v1.zip", "feed_b": "feed_v2.zip", "service_date": "2026-04-15"},
        )
        payload_diff = _unwrap(res_diff)
        assert payload_diff["summary"]["routes_added"] == 1
        assert payload_diff["summary"]["stops_added"] == 1
        assert "SCHEDULED GTFS timetable service" in payload_diff["metric_disclaimer"]
        assert len(payload_diff["feed_a"]["sha256"]) == 64

        # query_route_changes with tight limit
        res_routes = await server.call_tool(
            "query_route_changes",
            {
                "feed_a": "feed_v1.zip",
                "feed_b": "feed_v2.zip",
                "service_date": "2026-04-15",
                "status_filter": "added",
                "limit": 1,
            },
        )
        payload_routes = _unwrap(res_routes)
        assert payload_routes["returned"] == 1
        assert payload_routes["routes"][0]["route_id"] == "R9"

        # get_stop_changes_geojson
        res_geo = await server.call_tool(
            "get_stop_changes_geojson",
            {"feed_a": "feed_v1.zip", "feed_b": "feed_v2.zip", "service_date": "2026-04-15"},
        )
        payload_geo = _unwrap(res_geo)
        assert payload_geo["type"] == "FeatureCollection"
        assert len(payload_geo["features"]) == 1
        assert payload_geo["features"][0]["id"] == "S9"
        assert payload_geo["features"][0]["geometry"]["coordinates"] == [24.96, 60.18]

        # bbox filter excluding S9 (24.96, 60.18) -> 0 features
        res_geo_miss = await server.call_tool(
            "get_stop_changes_geojson",
            {
                "feed_a": "feed_v1.zip",
                "feed_b": "feed_v2.zip",
                "service_date": "2026-04-15",
                "bbox": [24.90, 60.15, 24.95, 60.17],
            },
        )
        payload_geo_miss = _unwrap(res_geo_miss)
        assert payload_geo_miss["metadata"]["total_matching_features"] == 0

        # query_stop_changes with bbox including S9 -> 1 stop
        res_stop_hit = await server.call_tool(
            "query_stop_changes",
            {
                "feed_a": "feed_v1.zip",
                "feed_b": "feed_v2.zip",
                "service_date": "2026-04-15",
                "status_filter": "added",
                "bbox": [24.95, 60.17, 24.97, 60.19],
            },
        )
        payload_stop_hit = _unwrap(res_stop_hit)
        assert payload_stop_hit["returned"] == 1
        assert payload_stop_hit["stops"][0]["stop_id"] == "S9"

    asyncio.run(_run())
