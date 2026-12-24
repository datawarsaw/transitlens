# GeoQuery MCP setup guide

`geoquery-mcp` is the read-only MCP server that ships with TransitLens. It lets an AI assistant compare GTFS Schedule ZIP files on your computer and explain the results. TransitLens calculates the numbers; the assistant only reads them.

- [Before you start](#before-you-start)
- [1. Choose how to run the server](#1-choose-how-to-run-the-server)
- [2. Add it to your client](#2-add-it-to-your-client): [Claude Desktop](#claude-desktop) · [Cursor](#cursor) · [Antigravity](#antigravity)
- [3. Try a worked example](#3-try-a-worked-example)
- [Tools](#tools)
- [Limits and privacy](#limits-and-privacy)
- [Troubleshooting](#troubleshooting)

## Before you start

1. Put the GTFS `.zip` files you want to compare in one folder. The server only sees `.zip` files at the top level of that folder, not in subfolders.
2. For options A and C below, install [uv](https://docs.astral.sh/uv/getting-started/installation/), which provides `uvx`. Option A also needs Git.

## 1. Choose how to run the server

Each block below is a complete config file, and the same JSON works in Claude Desktop, Cursor and Antigravity. If your config file already has an `mcpServers` object, add only the `"geoquery"` entry to it.

Replace `/absolute/path/to/gtfs-feeds` with your folder. On Windows, use forward slashes (`C:/gtfs-feeds`) or doubled backslashes (`C:\\gtfs-feeds`).

### Option A: from GitHub (works today)

```json
{
  "mcpServers": {
    "geoquery": {
      "command": "uvx",
      "args": [
        "--from",
        "git+https://github.com/datawarsaw/transitlens.git@v0.1.0",
        "geoquery-mcp"
      ],
      "env": {
        "TRANSITLENS_DATA_DIR": "/absolute/path/to/gtfs-feeds"
      }
    }
  }
}
```

The first start downloads and builds the package. Run this once in a terminal so your client does not have to wait for it:

```bash
uvx --from "git+https://github.com/datawarsaw/transitlens.git@v0.1.0" transitlens --help
```

### Option B: from a local checkout (works today)

```bash
git clone https://github.com/datawarsaw/transitlens.git
cd transitlens
uv venv
uv pip install -e .
```

macOS and Linux:

```json
{
  "mcpServers": {
    "geoquery": {
      "command": "/absolute/path/to/transitlens/.venv/bin/geoquery-mcp",
      "env": {
        "TRANSITLENS_DATA_DIR": "/absolute/path/to/gtfs-feeds"
      }
    }
  }
}
```

Windows:

```json
{
  "mcpServers": {
    "geoquery": {
      "command": "C:/absolute/path/to/transitlens/.venv/Scripts/geoquery-mcp.exe",
      "env": {
        "TRANSITLENS_DATA_DIR": "C:/absolute/path/to/gtfs-feeds"
      }
    }
  }
}
```

### Option C: from PyPI (no Git required)

[TransitLens 0.1.0 is available on PyPI](https://pypi.org/project/transitlens/0.1.0/). This example pins the same version as the GitHub option. Install [uv](https://docs.astral.sh/uv/getting-started/installation/) to get `uvx`; no checkout is required.

```json
{
  "mcpServers": {
    "geoquery": {
      "command": "uvx",
      "args": ["--from", "transitlens==0.1.0", "geoquery-mcp"],
      "env": {
        "TRANSITLENS_DATA_DIR": "/absolute/path/to/gtfs-feeds"
      }
    }
  }
}
```

## 2. Add it to your client

### Claude Desktop

1. Open **Settings → Developer → Edit Config**. This opens `claude_desktop_config.json`:
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
   - Linux: `~/.config/Claude/claude_desktop_config.json`
2. Paste the block you chose in step 1 and save.
3. Quit Claude Desktop completely and start it again.

Reference: [Connect to local MCP servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers).

### Cursor

Paste the block you chose in step 1 into one of these files:

- `~/.cursor/mcp.json` to use the server in every project
- `.cursor/mcp.json` in a project folder to use it in that project only

In a project file you can point to a folder inside the project, for example `"TRANSITLENS_DATA_DIR": "${workspaceFolder}/data"`.

Reference: [Cursor MCP documentation](https://cursor.com/docs/mcp).

### Antigravity

Paste the block you chose in step 1 into one of these files:

- `~/.gemini/config/mcp_config.json` to use the server in every project
- `<workspace>/.agents/mcp_config.json` to use it in that workspace only

In the Antigravity IDE you can open the file from the agent panel: **⋯ → MCP Servers → Manage MCP Servers → View raw config**.

With the Antigravity CLI, one command adds option A to the global file:

```bash
agy mcp add -e TRANSITLENS_DATA_DIR=/absolute/path/to/gtfs-feeds geoquery -- uvx --from "git+https://github.com/datawarsaw/transitlens.git@v0.1.0" geoquery-mcp
```

Reference: [Antigravity MCP documentation](https://antigravity.google/docs/mcp).

## 3. Try a worked example

This example uses two small synthetic feeds, so you can reproduce every number. The output below comes from running TransitLens 0.1.0 over MCP; long responses are shortened where noted.

### Create the feeds

Save this as `make_feeds.py` and run `python make_feeds.py`. It needs only the Python standard library.

```python
# make_feeds.py - writes feeds/feed_v1.zip and feeds/feed_v2.zip (synthetic data)
import zipfile
from pathlib import Path

V1 = {
    "agency.txt": "agency_id,agency_name,agency_url,agency_timezone\nAG1,Demo Transit,https://example.org,Europe/Helsinki\n",
    "feed_info.txt": "feed_publisher_name,feed_publisher_url,feed_lang,feed_version\nDemo Transit,https://example.org,en,2026.1\n",
    "stops.txt": "stop_id,stop_name,stop_lat,stop_lon\n"
                 "S1,Central Station,60.1719,24.9414\n"
                 "S2,Market Square,60.1675,24.9525\n"
                 "S3,Harbor Terminal,60.1590,24.9560\n",
    "routes.txt": "route_id,agency_id,route_short_name,route_long_name,route_type\n"
                  "R1,AG1,10,Central - Harbor,3\n"
                  "R2,AG1,20,Central - Market Express,3\n",
    "calendar.txt": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                    "WK,1,1,1,1,1,0,0,20260101,20261231\n",
    "trips.txt": "route_id,service_id,trip_id\nR1,WK,T1\nR1,WK,T2\nR2,WK,T3\n",
    "stop_times.txt": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
                      "T1,08:00:00,08:00:00,S1,1\nT1,08:10:00,08:10:00,S2,2\nT1,08:20:00,08:20:00,S3,3\n"
                      "T2,08:30:00,08:30:00,S1,1\nT2,08:40:00,08:40:00,S2,2\nT2,08:50:00,08:50:00,S3,3\n"
                      "T3,09:00:00,09:00:00,S1,1\nT3,09:12:00,09:12:00,S2,2\n",
}

# Version 2: route 10 gets a third trip, route 20 is withdrawn, new route 30 serves
# a new stop, and Harbor Terminal moves.
V2 = dict(V1)
V2["feed_info.txt"] = V1["feed_info.txt"].replace("2026.1", "2026.2")
V2["stops.txt"] = V1["stops.txt"].replace("60.1590,24.9560", "60.1600,24.9560") + "S4,North Park,60.1800,24.9600\n"
V2["routes.txt"] = V1["routes.txt"].replace("R2,AG1,20,Central - Market Express,3", "R3,AG1,30,Central - North Park,3")
V2["trips.txt"] = V1["trips.txt"].replace("R2,WK,T3\n", "R1,WK,T4\nR3,WK,T5\n")
V2["stop_times.txt"] = "".join(
    line for line in V1["stop_times.txt"].splitlines(True) if not line.startswith("T3,")
) + (
    "T4,08:15:00,08:15:00,S1,1\nT4,08:25:00,08:25:00,S2,2\nT4,08:35:00,08:35:00,S3,3\n"
    "T5,09:00:00,09:00:00,S1,1\nT5,09:15:00,09:15:00,S4,2\n"
)

out = Path("feeds")
out.mkdir(exist_ok=True)
for name, files in {"feed_v1.zip": V1, "feed_v2.zip": V2}.items():
    with zipfile.ZipFile(out / name, "w", zipfile.ZIP_STORED) as zf:
        for member, text in files.items():
            info = zipfile.ZipInfo(member, date_time=(2026, 1, 1, 0, 0, 0))
            info.create_system = 3  # same bytes, and so same SHA-256, on every OS
            zf.writestr(info, text.encode("utf-8"))
```

Set `TRANSITLENS_DATA_DIR` to the absolute path of the new `feeds` folder and restart your client.

### Ask a question

> Using geoquery, compare feed_v1.zip with feed_v2.zip for 2026-04-15. Which routes changed, and did any stops move?

The assistant should call `diff_gtfs_summary`, `query_route_changes` and `query_stop_changes`. The exact calls and wording vary by model, but the figures should match the ones below.

### `diff_gtfs_summary`

Arguments:

```json
{"feed_a": "feed_v1.zip", "feed_b": "feed_v2.zip", "service_date": "2026-04-15"}
```

The `summary` object from the response:

<!-- verify: diff_gtfs_summary summary -->
```json
{
  "routes_added": 1,
  "routes_removed": 1,
  "routes_changed": 1,
  "routes_unchanged": 0,
  "stops_added": 1,
  "stops_removed": 0,
  "stops_changed": 3,
  "stops_unchanged": 0,
  "trips_a": 3,
  "trips_b": 4,
  "trips_delta": 1,
  "departures_a": 8,
  "departures_b": 11,
  "departures_delta": 3,
  "overnight_trips_a": 0,
  "overnight_trips_b": 0,
  "ambiguity_count": 0
}
```

The response also includes the resolved dates, any ambiguity notices, and the SHA-256 hash of each feed. If you used the script above, the hashes are:

- `feed_v1.zip`: `a8156fd49e4a67aa998f76ebbed5d69561028d869f4de8edf6bf5a2d7c0ec76b`
- `feed_v2.zip`: `6a2e2c03ebd920e1d69015db28b68ee472e089434dbc21d7acdf0990e5c53d6e`

### `query_route_changes`

With the same arguments, this returns three routes. This is the first:

<!-- verify: query_route_changes routes 0 -->
```json
{
  "route_id": "R1",
  "route_short_name": "10",
  "route_long_name": "Central - Harbor",
  "route_type": "3",
  "status": "changed",
  "trips_a": 2,
  "trips_b": 3,
  "trips_delta": 1,
  "departures_a": 6,
  "departures_b": 9,
  "departures_delta": 3,
  "avg_headway_min_a": 30.0,
  "avg_headway_min_b": 15.0,
  "avg_headway_delta_min": -15.0,
  "overnight_trips_a": 0,
  "overnight_trips_b": 0,
  "changed_fields": ["trips", "departures", "avg_headway_min"]
}
```

Route 10 gained one trip, and its average scheduled headway went from 30 to 15 minutes. The other two are route 20 (`removed`, 1 trip to 0) and route 30 (`added`, 0 trips to 1).

### `query_stop_changes`

Add a bounding box, in the order `[min_lon, min_lat, max_lon, max_lat]`, to look at one area:

```json
{
  "feed_a": "feed_v1.zip",
  "feed_b": "feed_v2.zip",
  "service_date": "2026-04-15",
  "bbox": [24.95, 60.15, 24.97, 60.19]
}
```

This returns three of the four stops, because Central Station is outside the box. This is the first:

<!-- verify: query_stop_changes stops 0 -->
```json
{
  "stop_id": "S3",
  "stop_name": "Harbor Terminal",
  "stop_lat_a": 60.159,
  "stop_lon_a": 24.956,
  "stop_lat_b": 60.16,
  "stop_lon_b": 24.956,
  "moved_meters": 111.19,
  "status": "changed",
  "departures_a": 2,
  "departures_b": 3,
  "departures_delta": 1,
  "routes_served_a": 1,
  "routes_served_b": 1,
  "changed_fields": ["coordinates", "departures"]
}
```

Harbor Terminal moved 111.19 m and gained one scheduled departure. The other two are North Park (`added`) and Market Square (`changed`, now served by one route instead of two).

## Tools

| Tool | What it returns |
| --- | --- |
| `list_available_feeds` | The `.zip` files in your data folder |
| `inspect_gtfs_feed` | Counts, calendar range, hash and publisher details for one feed |
| `diff_gtfs_summary` | Overall change counts, resolved dates and ambiguity notices |
| `query_route_changes` | Trip, departure and headway changes for each route |
| `query_stop_changes` | Location and service changes for each stop, with an optional bounding box |
| `get_stop_changes_geojson` | Added, removed and changed stops as GeoJSON points |
| `get_route_shapes_geojson` | Route lines from `shapes.txt` as GeoJSON; empty if neither feed has shapes |

The five comparison tools take `service_date` (`YYYY-MM-DD`) or `day_type` (`weekday`, `saturday` or `sunday`), but not both. With neither, they compare a representative weekday.

## Limits and privacy

- All figures describe the scheduled timetable, not ridership or real-time operation.
- The server does not write files, fetch URLs or run SQL supplied by the assistant. It only opens `.zip` files at the top level of `TRANSITLENS_DATA_DIR`.
- Responses contain at most 200 items, or 50 routes for `get_route_shapes_geojson`.
- The server runs on your computer, but your AI client sends the tool results to its model provider.
- Each comparison reads both feeds again, so large feeds take longer.

## Troubleshooting

**The client cannot find `uvx`.** Desktop apps do not always use your terminal's `PATH`. Set `command` to the full path, which `which uvx` (macOS and Linux) or `where.exe uvx` (Windows) prints.

**`invalid peer certificate: UnknownIssuer`.** Your network or antivirus software inspects TLS traffic, and `uv` does not trust its certificate. Add `"UV_SYSTEM_CERTS": "1"` to `env` so that `uv` uses your system's certificates.

**`GTFS feed not found.`** Check that `TRANSITLENS_DATA_DIR` is an absolute path and that the file is directly inside that folder. Ask the assistant to call `list_available_feeds` to see what the server can read.

**`Use a plain .zip filename in the configured data directory.`** The assistant passed a path or URL. Ask it to use only the filename, such as `feed_v1.zip`.

**The server does not start in Claude Desktop.** Read `mcp-server-geoquery.log` in `~/Library/Logs/Claude` (macOS), `%APPDATA%\Claude\logs` (Windows) or `~/.config/Claude/logs` (Linux).
