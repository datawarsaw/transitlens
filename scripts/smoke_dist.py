"""Smoke-test an installed TransitLens: the CLI and all seven MCP tools over stdio.

    uv run --isolated --no-project --with dist/*.whl python scripts/smoke_dist.py

Run with an installed wheel, not the source tree. Uses a tiny synthetic feed.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

FEED = {
    "agency.txt": "agency_id,agency_name,agency_url,agency_timezone\nA,Demo,https://example.org,Europe/Helsinki\n",
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\nS1,One,60.17,24.94\nS2,Two,60.16,24.95\n",
    "routes.txt": "route_id,agency_id,route_short_name,route_type\nR1,A,10,3\n",
    "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                    "WK,1,1,1,1,1,0,0,20260101,20261231\n",
    "trips.txt": "route_id,service_id,trip_id\nR1,WK,T1\n",
    "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                      "T1,08:00:00,08:00:00,S1,1\nT1,08:10:00,08:10:00,S2,2\n",
}
MORE = {"trips.txt": "R1,WK,T2\n", "stop_times.txt": "T2,09:00:00,09:00:00,S1,1\nT2,09:10:00,09:10:00,S2,2\n"}


def write_feed(path: Path, extra: dict[str, str]) -> None:
    with zipfile.ZipFile(path, "w") as archive:
        for name, text in FEED.items():
            archive.writestr(name, text + extra.get(name, ""))


def command(name: str) -> str:
    found = shutil.which(name)
    assert found, f"{name} is not on PATH"
    return found


def cli(data: Path) -> None:
    run = lambda *args: subprocess.run(  # noqa: E731
        [command("transitlens"), *args], check=True, capture_output=True, text=True, encoding="utf-8", cwd=data)
    run("--help")
    run("inspect", "a.zip")
    run("diff", "a.zip", "b.zip", "--date", "2026-02-04", "--out-dir", "bundle")
    report = next((data / "bundle").glob("*.json"), None)
    assert report and (data / "bundle" / "report.html").is_file(), "CLI wrote no bundle"
    print("PASS CLI help, inspect and diff bundle")


async def mcp(data: Path) -> None:
    both = {"feed_a": "a.zip", "feed_b": "b.zip", "service_date": "2026-02-04"}
    calls = {
        "list_available_feeds": {},
        "inspect_gtfs_feed": {"feed_name": "a.zip"},
        "diff_gtfs_summary": both,
        "query_route_changes": both,
        "query_stop_changes": both,
        "get_stop_changes_geojson": both,
        "get_route_shapes_geojson": both,
    }
    server = StdioServerParameters(
        command=command("geoquery-mcp"), env={**os.environ, "TRANSITLENS_DATA_DIR": str(data)})
    async with stdio_client(server) as (read, write), ClientSession(read, write) as session:
        await session.initialize()
        names = sorted(tool.name for tool in (await session.list_tools()).tools)
        assert names == sorted(calls), names
        for name, arguments in calls.items():
            result = await session.call_tool(name, arguments)
            text = result.content[0].text
            assert not getattr(result, "is_error", False), f"{name}: {text}"
            payload = json.loads(text)
            assert "error" not in payload, f"{name}: {payload}"
            if name == "diff_gtfs_summary":
                assert payload["summary"]["trips_delta"] == 1, payload["summary"]
            print(f"PASS MCP {name}")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        data = Path(folder)
        write_feed(data / "a.zip", {})
        write_feed(data / "b.zip", MORE)
        cli(data)
        asyncio.run(asyncio.wait_for(mcp(data), 120))
    import transitlens

    print("PASS installed from", Path(transitlens.__file__).parent, sys.version.split()[0])
