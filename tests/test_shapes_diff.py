"""Regression tests for route geometry and bounded MCP responses."""

import asyncio
from pathlib import Path

import pytest
from mcp.server.mcpserver.exceptions import ToolError

from geoquery_mcp.server import create_server
from tests.conftest import base_synthetic_feed, write_gtfs_zip
from transitlens.diff import compare_feeds
from transitlens.models import DiffConfig
from transitlens.shapes import build_routes_diff_geojson


def _feed_with_shape(points: int = 3) -> dict[str, str]:
    feed = base_synthetic_feed()
    feed["trips.txt"] = feed["trips.txt"].replace("direction_id", "direction_id,shape_id").replace(
        ",0\n", ",0,SH1\n"
    ).replace("T3,0,SH1", "T3,0,SH2")
    feed["shapes.txt"] = (
        "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
        + "".join(f"SH1,60.17,{24.9 + i * 0.0001:.6f},{i}\n" for i in range(points))
        + "SH2,60.17,24.90,1\nSH2,60.17,24.91,2\nSH2,60.17,24.92,3\n"
    )
    return feed


def test_geometry_only_detour(tmp_path: Path) -> None:
    feed = _feed_with_shape()
    a = write_gtfs_zip(tmp_path / "a.zip", feed)
    feed["shapes.txt"] = feed["shapes.txt"].replace("SH2,60.17,24.91", "SH2,60.1718,24.91")
    b = write_gtfs_zip(tmp_path / "b.zip", feed)
    report = compare_feeds(a, b, DiffConfig(service_date="2026-04-15"))
    result = build_routes_diff_geojson(a, b, report, status_filter="changed_only", max_routes=1)
    feature, = result["features"]
    assert feature["id"] == "R2"
    props = feature["properties"]
    assert props["status"] == "unchanged"
    assert props["geometry_changed"] is True
    assert props["change_reason"] == "geometry_only"
    assert props["max_deviation_m"] == 200.2
    assert result["metadata"]["total_matching_routes"] == 1
    assert not build_routes_diff_geojson(a, b, report, geometry_threshold_m=201)["features"]
    assert not build_routes_diff_geojson(a, b, report, include_geometry_only_changes=False)["features"]


def test_shape_vertex_cap(tmp_path: Path) -> None:
    path = write_gtfs_zip(tmp_path / "a.zip", _feed_with_shape(701))
    report = compare_feeds(path, path, DiffConfig(service_date="2026-04-15"))
    result = build_routes_diff_geojson(path, path, report, status_filter="all", max_points_per_shape=999)
    coords = result["features"][0]["geometry"]["coordinates"]
    assert len(coords) == 500
    assert coords[0] == [24.9, 60.17]
    assert coords[-1] == [24.97, 60.17]
    assert result["metadata"]["points_decimated"] is True
    assert result["features"][0]["properties"]["max_deviation_m"] == 0.0


def test_mcp_truncates_feed_info(tmp_path: Path) -> None:
    feed = base_synthetic_feed()
    feed["feed_info.txt"] = feed["feed_info.txt"].replace("Demo Transit", "X" * 5000)
    write_gtfs_zip(tmp_path / "feed.zip", feed)
    server = create_server(tmp_path)
    result = asyncio.run(server.call_tool("inspect_gtfs_feed", {"feed_name": "feed.zip"}))
    info = result.structured_content["provenance"]["feed_info"]
    assert info["feed_publisher_name"] == "X" * 256 + "…"
    assert info["feed_lang"] == "en"


@pytest.mark.parametrize("name, message", [("../private.zip", "plain"), ("missing.zip", "not found")])
def test_mcp_safe_errors(tmp_path: Path, name: str, message: str) -> None:
    server = create_server(tmp_path)
    with pytest.raises(ToolError, match=message) as error:
        asyncio.run(server.call_tool("inspect_gtfs_feed", {"feed_name": name}))
    assert name not in str(error.value)
