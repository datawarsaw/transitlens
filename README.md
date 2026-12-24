# TransitLens & GeoQuery MCP

[![CI](https://github.com/datawarsaw/transitlens/actions/workflows/ci.yml/badge.svg)](https://github.com/datawarsaw/transitlens/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

Deterministic GTFS Schedule version-diff engine, CLI, interactive offline HTML map & report, and read-only GeoQuery MCP server built on Python + DuckDB.

- **Live interactive demo (Helsinki HSL, CC BY 4.0):** https://datawarsaw.github.io/transitlens/
- **Releases & wheels:** https://github.com/datawarsaw/transitlens/releases

## What It Does

TransitLens compares two GTFS Schedule ZIP versions for an explicit service date or representative day-type (`weekday`, `saturday`, `sunday`) and produces reproducible, source-linked outputs:

- **Deterministic diffs:** Added, removed, and changed routes and stops, scheduled trips, stop departures, average headways, stop coordinate displacement (meters), overnight (`>= 24:00:00`) trips, and full `frequencies.txt` headway expansion.
- **Route geometry comparison (`shapes.txt`):** Detects route detours and alignment shifts (`>= 25 m`) between feed versions—even when scheduled trip counts are unchanged—with deterministic vertex decimation (`<= 500` points/shape).
- **Explicit ambiguity & provenance:** SHA-256 feed hashes, `feed_info.txt` publisher metadata, optional `MobilityData/gtfs-validator` summary attachment, and explicit `STOP_ID_CHURN_SUSPECTED` / `FREQUENCIES_TXT_EXPANDED` / `COORDINATE_OUT_OF_RANGE` notices (never silently equated).
- **Exports:** Canonical JSON, spreadsheet-safe CSV (`routes_diff.csv`, `stops_diff.csv` with formula-injection neutralization and `--raw-csv` opt-out), RFC 7946 GeoJSON (`stops_diff.geojson`, `routes_diff.geojson`), and a 100% offline interactive HTML map & report (`report.html`) with WCAG AA contrast and keyboard navigation.
- **GeoQuery MCP:** A thin, typed, read-only MCP server (`geoquery-mcp`) exposing 7 bounded analytical tools over the deterministic core (with WGS84 `bbox` filtering, `ToolError` handling, and untrusted-string truncation) so AI assistants explain exact results without calculating or inventing spatial metrics.

## Quickstart

```bash
uv venv
uv pip install -e ".[dev]"
pytest -v
```

### CLI

```bash
# Inspect a single GTFS Schedule ZIP
transitlens inspect ./data/feed.zip

# Compare two GTFS versions on a specific date and export JSON/CSV/GeoJSON/HTML
transitlens diff ./data/feed_v1.zip ./data/feed_v2.zip \
  --date 2026-04-15 \
  --include-route-shapes \
  --attribution "Contains public transit data licensed under CC BY 4.0." \
  --out-dir ./out/diff_demo
```

### Read-Only GeoQuery MCP Server

```bash
export TRANSITLENS_DATA_DIR="./data"
geoquery-mcp
```

## Use with AI assistants (GeoQuery MCP)

Connect Claude Desktop, Cursor or Antigravity to `geoquery-mcp`, then ask questions such as "Which routes changed between these two feeds?" This config runs the server from GitHub and needs [uv](https://docs.astral.sh/uv/) and Git:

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

The [GeoQuery MCP setup guide](docs/mcp-guide.md) covers config file locations, other ways to run the server, and a worked example you can reproduce.

## Documentation

- [GeoQuery MCP setup guide](docs/mcp-guide.md)
- [Discovery & OSS Landscape Report](docs/discovery-report.md)
- [Minimal Architecture](docs/architecture.md)
- [Public MVP Backlog & Acceptance Criteria](docs/mvp-backlog.md)
- [Independent QA Audit](docs/qa-audit.md)
- [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)
