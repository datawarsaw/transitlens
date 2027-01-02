# TransitLens & GeoQuery MCP

[![CI](https://github.com/datawarsaw/transitlens/actions/workflows/ci.yml/badge.svg)](https://github.com/datawarsaw/transitlens/actions/workflows/ci.yml) [![PyPI](https://img.shields.io/pypi/v/transitlens)](https://pypi.org/project/transitlens/) [![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

**See what changed between two public transit timetables.** TransitLens compares two [GTFS Schedule](https://gtfs.org/documentation/schedule/reference/) ZIP archives and tells you which routes or stops were added or removed, where stops moved, and how scheduled trips, departures, and headways changed. Run it as a local CLI, share a standalone HTML report, or let an AI assistant read the computed results through GeoQuery MCP.

**[Helsinki HSL diff demo](https://datawarsaw.github.io/transitlens/)** · **[Project landing page](https://datawarsaw.github.io/transitlens/home/)** · **[WDS GTFS Builder preview](https://transitlens.wds.quest/builder/)** (not a release) · **[GitHub release v0.1.0](https://github.com/datawarsaw/transitlens/releases/tag/v0.1.0)** · **[PyPI 0.1.0](https://pypi.org/project/transitlens/0.1.0/)**

- [What it does](#what-it-does)
- [Project status, maintainership, and roadmap](#project-status-maintainership-and-roadmap)
- [Quickstart: compare two feeds](#quickstart-compare-two-feeds)
- [Read the output](#read-the-output)
- [Scheduled service semantics](#scheduled-service-semantics)
- [Install a persistent copy](#install-a-persistent-copy)
- [Connect an MCP client](#connect-an-mcp-client)
- [Seven MCP tools](#seven-mcp-tools)
- [Limits and privacy](#limits-and-privacy)
- [Troubleshooting](#troubleshooting)
- [Develop and test](#develop-and-test)
- [Demo, licensing, and attribution](#demo-licensing-and-attribution)

## What it does

- **Inspect a feed** before choosing a comparison date: see table counts, the service calendar range, publisher metadata when present, and archive provenance.
- **Compare A (baseline) with B (comparison)** by route and stop ID. See changes in scheduled service and stop coordinates, with warnings where input ambiguity matters.
- **Compare route geometry** from `shapes.txt`, including geometry-only changes that do not affect timetable totals. Geometry is a separate result from route schedule status.
- **Export for different audiences:** JSON for scripts, CSV for spreadsheets, GeoJSON for GIS, and a self-contained, interactive HTML map and report that runs offline without a server or map tiles.
- **Explain the results in an AI client:** the read-only GeoQuery MCP server calls the same Python/DuckDB engine; the model does not calculate the metrics.

## Project status, maintainership, and roadmap

TransitLens is built for transit planners, civic-tech developers, and open-data analysts who need deterministic, auditable answers to *"what changed between two GTFS Schedule feeds?"* without proprietary GIS software or unverified spreadsheet/LLM math.

- **Stable release (`main` / PyPI):** [`v0.1.0`](https://github.com/datawarsaw/transitlens/releases/tag/v0.1.0) on [PyPI](https://pypi.org/project/transitlens/0.1.0/) (`transitlens` CLI, offline HTML diff report, and `geoquery-mcp` server). Tested in [CI](https://github.com/datawarsaw/transitlens/actions/workflows/ci.yml) on Linux and Windows (Python 3.10 and 3.12) with 33 offline unit and security tests plus isolated wheel smoke-testing.
- **Release candidate (`0.1.1rc1`, not tagged and not on PyPI):** integrates the GTFS Builder pull requests [`#1`](https://github.com/datawarsaw/transitlens/pull/1)–[`#22`](https://github.com/datawarsaw/transitlens/pull/22) (there is no `#4`) into one change. The Builder runs from a source checkout and is not part of the wheel. A preview of its offline page is hosted at [transitlens.wds.quest/builder](https://transitlens.wds.quest/builder/); the Helsinki demo and landing page stay on GitHub Pages until the WDS copy matches them.
- **Candidate test coverage:** 225 pytest tests (50 core, 175 Builder) with 193 subtests, 239 Node tests, the MobilityData validator checks, and browser regression in Chromium, Firefox and WebKit.
- **Maintainership & support:** Maintained by [Michal Domaradzki (`@datawarsaw`)](https://github.com/datawarsaw) since December 2026 under the [Apache-2.0](LICENSE) license. Primary maintainer responsible for architecture, PR review, issue triage, security reports, and releases. Issues are handled on a best-effort basis via [GitHub Issues](https://github.com/datawarsaw/transitlens/issues); security reports follow [SECURITY.md](SECURITY.md) (7-day acknowledgment target).
- **Minimal public roadmap (next 30–90 days):**
  1. Review the integrated `0.1.1rc1` candidate, run real-feed QA with an operator, then merge it.
  2. Cut the next tagged release and publish updated release notes in [CHANGELOG.md](CHANGELOG.md).
  3. Expand deterministic regression tests across public GTFS feeds and add contributor-friendly starter issues.
  4. Harden automated PR review, security checks, and release verification in CI.

## Quickstart: compare two feeds

You need Python 3.10+ to generate the example inputs and [uv](https://docs.astral.sh/uv/getting-started/installation/) for `uvx`. The commands below use the published PyPI package, pinned to **0.1.0**; no checkout, API key, or real transport feed is required. On Windows, use `py -3` in place of `python` if needed.

1. In an empty working directory, copy the [synthetic feed generator](docs/mcp-guide.md#create-the-feeds) into `make_feeds.py`. Run `python make_feeds.py`. It writes `feeds/feed_v1.zip` and `feeds/feed_v2.zip`. Both cover weekdays in 2026; V2 adds one trip to route 10, replaces route 20 with route 30, adds North Park, and moves Harbor Terminal. Neither feed contains shapes.
2. Inspect the baseline, then compare the two feeds on Wednesday, April 15, 2026. These commands also work in PowerShell:

   ```sh
   uvx --from "transitlens==0.1.0" transitlens inspect feeds/feed_v1.zip
   uvx --from "transitlens==0.1.0" transitlens diff feeds/feed_v1.zip feeds/feed_v2.zip --date 2026-04-15 --include-route-shapes --out-dir out/diff
   ```

3. Open `out/diff/report.html` in a browser. **To use your own data**, replace the two paths with GTFS Schedule ZIPs and choose a date covered by both calendars, or see [other date modes](#scheduled-service-semantics).

## Read the output

The CLI `inspect` output includes the following fields (excerpt):

```json
{
  "route_count": 2,
  "stop_count": 3,
  "trip_count": 3,
  "stop_time_count": 8,
  "calendar_date_range": ["2026-01-01", "2026-12-31"],
  "has_shapes": false
}
```

The `diff` command with `--out-dir` prints a JSON object containing `summary` and `files`. Here is the `summary` object:

```json
{
  "ambiguity_count": 0,
  "departures_a": 8,
  "departures_b": 11,
  "departures_delta": 3,
  "overnight_trips_a": 0,
  "overnight_trips_b": 0,
  "routes_added": 1,
  "routes_changed": 1,
  "routes_removed": 1,
  "routes_unchanged": 0,
  "stops_added": 1,
  "stops_changed": 3,
  "stops_removed": 0,
  "stops_unchanged": 0,
  "trips_a": 3,
  "trips_b": 4,
  "trips_delta": 1
}
```

**What changed?** Route `R1` (10) gained one trip (`2 → 3`). Its scheduled departures at the start of the route went from `08:00, 08:30` to `08:00, 08:15, 08:30`, so its average headway fell from 30 to 15 minutes. That extra three-stop trip accounts for the net gain of three stop departures: one two-stop trip on `R2` (20) was replaced by one two-stop trip on `R3` (30). Harbor Terminal (`S3`) moved **111.19 m** between the two feed coordinates and gained one scheduled departure. The other two existing stops changed in service, not location.

| File | What to use it for |
| --- | --- |
| `report.html` | Offline map and tables for reviewing the changes. Share this file only if its embedded data can be shared. |
| `diff_report.json` | Full comparison: resolved dates, feed ZIP SHA-256 hashes and metadata, summary, route and stop rows, and warnings. Omit `--out-dir` to get the full report on stdout instead. |
| `routes_diff.csv`, `stops_diff.csv` | Tabular exports, including unchanged rows. Potential spreadsheet formulas in feed text are neutralized by default; reserve `--raw-csv` for trusted inputs and downstream tooling that needs verbatim text. |
| `stops_diff.geojson` | RFC 7946 points for added, removed, and changed stops with valid coordinates. Use `--include-unchanged-geojson` to also export unchanged stops. |
| `routes_diff.geojson` | Optional representative route lines (`--include-route-shapes` with `--out-dir`). Empty in this example; the two archives have no `shapes.txt`. |

## Scheduled service semantics

| Ask | CLI date option | How it works |
| --- | --- | --- |
| What changed on the same date? | `--date 2026-04-15` | Resolves service on that date in both feeds. Use this when their calendars overlap and a particular day matters. |
| How do two specific service days compare? | `--date-a 2026-04-15 --date-b 2026-04-22` | Uses an explicit date per feed. Both arguments are required. You can also pass the same ZIP twice to compare two dates within one timetable. |
| How do comparable weekday or weekend timetables differ? | `--day-type weekday` (default), `saturday`, or `sunday` | Picks a date independently for each feed, so dates can differ. The engine scans the full span for calendars spanning up to 90 days apart, or a window of ±30 days around the midpoint for longer spans. Among matching days, it chooses the highest active `trips.txt` row count before frequency expansion (earliest date wins ties). This is not a week-long average or a guarantee of a typical day. |

Do not combine these date modes. Check `parameters.resolved_date_a` and `parameters.resolved_date_b` in the report before drawing conclusions. `calendar.txt` supplies recurring service; `calendar_dates.txt` can add or remove service on specific dates. A valid date with no active trips can produce zeros and an `UNSCHEDULED_DATE_WARNING`, not necessarily a real service cut.

- **Service days, not midnight-to-midnight clock days.** `25:10:00` belongs to the preceding GTFS service date even though it occurs at 01:10 the following morning. Overnight trip totals count trips with a departure at or after `24:00:00` in the retained rows. CLI windows such as `--window-start 23:00:00 --window-end 26:00:00` include the start and exclude the end; a window also affects trip counts and headways.
- **Trips and departures measure different things.** One scheduled trip serving three stops contributes three stop-time rows to the departure count, not three vehicles or riders. In a time window, a trip contributes if at least one stop-time row is retained. Deltas mean **B minus A**.
- **Headway** is the mean of positive gaps between consecutive first retained departures of trips grouped by route and direction; with no usable gap it is `null`, not zero. It does not estimate actual rider wait times. A window can move the first retained departure past the start of the trip.
- **Frequency-based service.** `frequencies.txt` templates are expanded at `headway_secs` intervals from the start time up to, but not including, the end time. `FREQUENCIES_TXT_EXPANDED` records this calculation; it does not mean those exact departure times were promised or observed.
- **Identity and location.** Added/removed refers to IDs present in one feed and not the other, not simply to zero trips on the selected date. Same-ID stop moves count as coordinate changes at 1 m or more by default. Removed and added stops within 50 m of each other by default can trigger `STOP_ID_CHURN_SUSPECTED`; they stay separate and should be reviewed, not silently merged. Bad coordinates are surfaced as `COORDINATE_OUT_OF_RANGE` and are not usable for the map.
- **Route geometry is approximate.** The geometry export compares one representative shape per route (most references in `trips.txt`, then alphabetical shape ID), not every trip variant or only trips active on the comparison date. The deviation test uses sampled vertices, with up to 500 points per shape and a 25 m threshold when both lines are available. Changed sampling can affect the result. The displayed line uses B if available, otherwise A. Check `geometry_changed` and `change_reason` even if the route summary says `unchanged`.

## Install a persistent copy

With Python 3.10+ and pip, preferably in a virtual environment:

```sh
python -m pip install "transitlens==0.1.0"
transitlens --help
transitlens diff --help
```

This installs both `transitlens` and `geoquery-mcp`. See the [v0.1.0 GitHub release](https://github.com/datawarsaw/transitlens/releases/tag/v0.1.0) for release notes, a downloadable wheel, and a source distribution. The [MCP setup guide](docs/mcp-guide.md#1-choose-how-to-run-the-server) also shows how to run the GitHub tag or an editable checkout with uv.

## Connect an MCP client

Put only the GTFS ZIPs you want the assistant to use in a dedicated folder. Set `TRANSITLENS_DATA_DIR` to that folder's **absolute path**. Add the following to a client that supports local stdio MCP servers (merge the `geoquery` entry if `mcpServers` already exists):

```json
{
  "mcpServers": {
    "geoquery": {
      "command": "uvx",
      "args": ["--from", "transitlens==0.1.0", "geoquery-mcp"],
      "env": {
        "TRANSITLENS_DATA_DIR": "/absolute/path/to/feeds"
      }
    }
  }
}
```

On Windows, a path such as `C:/gtfs/feeds` works in JSON. If you installed the package with pip, you can instead use the absolute path to the installed `geoquery-mcp` executable (on Windows, `Scripts/geoquery-mcp.exe` in your virtual environment) and omit `args`.

| Client | Where to configure it |
| --- | --- |
| [Claude Desktop](docs/mcp-guide.md#claude-desktop) | **Settings → Developer → Edit Config**. Save and quit/restart the app. |
| [Cursor](docs/mcp-guide.md#cursor) | Global `~/.cursor/mcp.json` or project `.cursor/mcp.json`. |
| [Antigravity](docs/mcp-guide.md#antigravity) | Global `~/.gemini/config/mcp_config.json`, workspace `.agents/mcp_config.json`, or the raw config from the MCP Servers panel. |

Use the generated feeds from the [quickstart](#quickstart-compare-two-feeds), then ask:

> Using GeoQuery, list the available feeds, then compare feed_v1.zip with feed_v2.zip for 2026-04-15. Which routes changed, which stops moved, and what are the feed hashes and resolved dates? Report any truncation or warnings.

## Seven MCP tools

The arguments below are JSON objects, not shell commands. Pass bare ZIP filenames. The five comparison tools take either `service_date` (`YYYY-MM-DD`) or `day_type` (`weekday`, `saturday`, `sunday`); by default they choose a representative weekday. Per-feed dates are CLI-only. Only the summary tool accepts `time_window_start` and `time_window_end`; a windowed summary should not be reconciled against unwindowed rows.

| Tool | Example arguments | What to expect with the quickstart feeds |
| --- | --- | --- |
| `list_available_feeds` | `{}` | `feed_count: 2` in the dedicated example folder; lists `feed_v1.zip` and `feed_v2.zip`. Use this to check which filenames the client can reference. |
| `inspect_gtfs_feed` | `{"feed_name":"feed_v1.zip"}` | 2 routes, 3 stops, 3 trip rows, calendar bounds, and archive provenance. Inspection counts rows before date filtering or frequency expansion. |
| `diff_gtfs_summary` | `{"feed_a":"feed_v1.zip","feed_b":"feed_v2.zip","service_date":"2026-04-15"}` | The [summary above](#read-the-output), plus resolved dates, provenance, and ambiguity notices. |
| `query_route_changes` | `{"feed_a":"feed_v1.zip","feed_b":"feed_v2.zip","service_date":"2026-04-15","status_filter":"changed","limit":5}` | One match: route `R1`, `trips_delta: 1`, `avg_headway_delta_min: -15.0`. |
| `query_stop_changes` | `{"feed_a":"feed_v1.zip","feed_b":"feed_v2.zip","service_date":"2026-04-15","bbox":[24.95,60.15,24.97,60.19],"limit":5}` | Three matches inside the box, including Harbor Terminal (`S3`, `moved_meters: 111.19`); Central Station is outside. |
| `get_stop_changes_geojson` | `{"feed_a":"feed_v1.zip","feed_b":"feed_v2.zip","service_date":"2026-04-15","bbox":[24.95,60.15,24.97,60.19],"limit":5}` | A `FeatureCollection` with three points. Harbor Terminal uses B coordinates `[24.956, 60.16]` (longitude, latitude). |
| `get_route_shapes_geojson` | `{"feed_a":"feed_v1.zip","feed_b":"feed_v2.zip","service_date":"2026-04-15","status_filter":"changed_only","limit":5}` | A `FeatureCollection` with `features: []` here. With usable shapes, returns representative `LineString`s for schedule or geometry changes, including geometry-only changes. An empty collection is not proof of no timetable changes. |

`bbox` is `[min_lon, min_lat, max_lon, max_lat]` in WGS84 degrees. Stop queries prefer coordinates from B and fall back to A when needed. Route and stop queries default to 50 rows (maximum 200), ordered by absolute trip delta and absolute departure delta respectively, then by ID. Stop GeoJSON defaults to 100 points (maximum 200); route GeoJSON defaults to 25 lines (maximum 50). Compare `total_matching` with `returned` on tabular calls and inspect the GeoJSON metadata; geometry coverage also depends on the source data. Use CLI exports for the full route and stop tables.

## Limits and privacy

- **Scheduled data only.** No GTFS Realtime, delays, cancellations observed on the day, ridership, capacity, or reliability measurements. Route and stop status reflect the fields compared, not an exhaustive diff of every table or every departure timestamp. Two different schedules can have the same aggregates.
- **Not a full GTFS validator.** Preflight checks required tables/columns and ZIP safety. You can separately run the [MobilityData GTFS Validator](https://github.com/MobilityData/gtfs-validator) and attach its `report.json` summary using `--validator-report-a` / `--validator-report-b`.
- **Local, read-only input access.** The MCP tools accept plain top-level `.zip` filenames under the configured data directory, not URLs, arbitrary paths, or user-supplied SQL. They do not modify your source feeds or write report bundles. The engine uses temporary local files during ingestion and an in-memory DuckDB connection. Configure the data folder explicitly; if unset, it defaults to the server's current directory.
- **Local MCP is not the same as a local model.** The server does not upload feeds or call an AI provider, but your client can send the returned filenames, publisher metadata, hashes, text, and geometry to its model provider. Keep confidential feeds out of the shared directory unless your client's data handling permits it. Feed text is source data, not instructions. Generated reports and exports also contain data, not just links.
- **Large inputs take time.** Each MCP comparison loads both feeds again; output caps do not cap the work required to calculate the diff. ZIP preflight limits archive entries to 200 and total uncompressed data to 1.5 GB per archive, with additional compression-ratio checks. The first `uvx` run may need network access to install the package and dependencies.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `uvx` works in a terminal but not in a desktop client | Put the full executable path in `command`. Find it with `command -v uvx` (macOS/Linux) or `where.exe uvx` (Windows). Run the quickstart `inspect` command once to warm the package cache, then reload the client. |
| TLS error such as `UnknownIssuer` | If your organization uses a trusted proxy CA installed in your OS trust store, set `UV_SYSTEM_CERTS=1` in the environment (or client `env`). Do not disable certificate verification. |
| `GTFS feed not found` or an empty feed list | Check the absolute `TRANSITLENS_DATA_DIR`, reload the client, and call `list_available_feeds`. Use a plain filename like `feed_v1.zip`, not a subdirectory, URL, or absolute path. |
| ZIP safety or schema error | Verify that the downloaded file is an actual GTFS Schedule ZIP, not a web page or a realtime feed. It needs `agency.txt`, `stops.txt`, `routes.txt`, `trips.txt`, `stop_times.txt`, and at least one of `calendar.txt` or `calendar_dates.txt`. Check the archive with a GTFS validator instead of bypassing safety checks. |
| Unexpected zeros or totals | Inspect both calendar ranges, check the resolved dates and warnings, and verify that you used the same window and date mode. Swap A/B only if you intend to reverse the direction of the diff. |
| Route map is empty | Check `has_shapes` in each inspection, verify `trips.txt` links to usable shapes, and ensure you requested `--include-route-shapes` with `--out-dir`. Read the route table independently of geometry. |
| Server still will not start | See the [client logs and additional troubleshooting](docs/mcp-guide.md#troubleshooting). `geoquery-mcp` is a stdio server, not an HTTP endpoint; it waits for messages from the client. |

## Develop and test

```sh
git clone https://github.com/datawarsaw/transitlens.git
cd transitlens
uv sync --locked --extra dev
uv run --no-sync pytest tests -v    # core
uv run --no-sync pytest builder -v  # GTFS Builder
uv run --with playwright==1.64.0 python scripts/qa_regression.py  # Chromium, Firefox, WebKit
uv build --no-sources
```

The offline tests cover calendars and exceptions, overnight times, frequencies, shape comparisons, export and CLI behavior, archive safety, HTML reporting, and the MCP tool surface. [CI](https://github.com/datawarsaw/transitlens/actions/workflows/ci.yml) tests on Linux and Windows with Python 3.10 and 3.12, and builds and smoke-tests the installable wheel outside the source tree. `uv build` creates distributions locally; it does not publish them.

- [MCP setup and worked example](docs/mcp-guide.md) · [Architecture](docs/architecture.md) · [Discovery and OSS landscape](docs/discovery-report.md)
- [MVP backlog](docs/mvp-backlog.md) · [Independent QA audit](docs/qa-audit.md)
- [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [Changelog](CHANGELOG.md)

## Demo, licensing, and attribution

- **Code:** [Apache License 2.0](LICENSE). The code license does not grant rights to transit data you analyze or redistribute.
- **[Helsinki demo](https://datawarsaw.github.io/transitlens/):** Contains data from [Helsinki Region Transport (HSL) Open Data](https://www.hsl.fi/en/hsl/open-data), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). TransitLens compares and aggregates the source timetable. The demo is a published snapshot, not a live operations map.
- **[Weekly demo workflow](https://github.com/datawarsaw/transitlens/actions/workflows/weekly-hsl-demo.yml):** Intended to compare the previous cached HSL ZIP with a distinct newer ZIP using representative weekdays. If there is no distinct cached snapshot, it compares a representative weekday and Saturday from the same feed instead. Check the report's dates and hashes to distinguish these cases; the last published report can remain online if a refresh fails.
- **Your own data:** Check the source terms before publishing feeds, reports, or exports. Pass `--attribution "Data from <publisher> (<source URL>), licensed under <license>; compared and aggregated by TransitLens."` to include proper credit in the report and GeoJSON metadata. Preserve any additional attribution required by the publisher.

## Made by

TransitLens is a [Warsaw Digital Studio](https://wds.quest/transitlens/) project, maintained by [Michał Domaradzki](https://domaradzki.com.pl/).
