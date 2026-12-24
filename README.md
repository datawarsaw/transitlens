# TransitLens & GeoQuery MCP

Deterministic GTFS Schedule version-diff engine, CLI, interactive offline HTML report, and read-only GeoQuery MCP server built on Python + DuckDB.

> **Status:** Pre-release (`v0.1.0-alpha`), licensed under [Apache-2.0](LICENSE).

## What It Does

TransitLens compares two GTFS Schedule ZIP versions for an explicit service date or representative day-type (`weekday`, `saturday`, `sunday`) and produces reproducible, source-linked outputs:
- **Deterministic diffs:** Added, removed, and changed routes and stops, scheduled trips, stop departures, average headways, stop coordinate displacement (meters), and overnight (`>= 24:00:00`) trips.
- **Explicit ambiguity & provenance:** SHA-256 feed hashes, `feed_info.txt` publisher metadata, optional `MobilityData/gtfs-validator` summary attachment, and explicit `STOP_ID_CHURN_SUSPECTED` / `FREQUENCIES_TXT_NOT_EXPANDED` / `COORDINATE_OUT_OF_RANGE` warnings (never silently equated).
- **Exports:** Canonical JSON, CSV (`routes_diff.csv`, `stops_diff.csv`), RFC 7946 GeoJSON (`stops_diff.geojson`, optional `routes_diff.geojson`), and a 100% offline interactive HTML map & report (`report.html`).
- **GeoQuery MCP:** A thin, typed, read-only MCP server (`geoquery-mcp`) exposing 7 bounded analytical tools over the deterministic core so AI assistants explain exact results without calculating or inventing spatial metrics.

> **Known v0.1 limitation:** GTFS `frequencies.txt` headway rules are not yet expanded into individual trips. When `frequencies.txt` is present in either feed, TransitLens emits an explicit `FREQUENCIES_TXT_NOT_EXPANDED` warning.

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

## Documentation

- [Discovery & OSS Landscape Report](docs/discovery-report.md)
- [Minimal Architecture](docs/architecture.md)
- [Public MVP Backlog & Acceptance Criteria](docs/mvp-backlog.md)
- [Independent QA Audit](docs/qa-audit.md)
- [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md) · [Code of Conduct](CODE_OF_CONDUCT.md)
