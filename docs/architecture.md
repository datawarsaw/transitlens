# TransitLens & GeoQuery MCP — Minimal Architecture

## 1. Stack Comparison

| Dimension | Option A: Python + DuckDB *(Selected)* | Option B: Python + Pandas / GeoPandas / `gtfs-kit` | Option C: Go (`transitland-lib`) or Rust |
|---|---|---|---|
| **Install & portability (Win/Mac/Linux)** | Single wheel (`duckdb`), zero GDAL/PROJ/GEOS native build issues | Heavy native stack (GDAL, Shapely, PyOGRIO); frequent Windows wheel friction | Fast single binary, harder Python/data-science interop |
| **Performance on large GTFS (e.g. HSL ~3M+ `stop_times`)** | Fast columnar SQL execution, low memory, streaming CSV ingest | High RAM (1–2+ GB in Pandas for metro feeds) | Very fast, low memory |
| **Deterministic SQL & spatial** | Exact SQL joins, optional DuckDB Spatial extension, pure-SQL/Python Haversine + RFC 7946 GeoJSON offline | GeoPandas CRS/geometry ops | Custom implementation needed |
| **MCP & contributor ergonomics** | Official `mcp` Python SDK + Pydantic v2; native language of transport analysts | Official `mcp` SDK | Smaller contributor pool among urban/transport analysts; `transitland-lib` is GPLv3 |

**Selection:** **Option A — Python 3.10+ + DuckDB + Pydantic v2 + `mcp` (FastMCP)**.
Offline-first: exact Haversine distance and RFC 7946 GeoJSON (`[lon, lat]`) work without requiring external DuckDB extension downloads; DuckDB Spatial can be enabled optionally for polygon/isochrone/GeoParquet phases.

---

## 2. System Boundaries

```
┌────────────────────────────────────────────────────────────────────┐
│                     Consumers (Thin Shells)                        │
│  ┌──────────────┐   ┌───────────────────────┐   ┌───────────────┐  │
│  │  CLI         │   │  GeoQuery MCP Server  │   │ Static Report │  │
│  │ `transitlens`│   │  (Read-only, bounded) │   │ HTML / Map    │  │
│  └──────┬───────┘   └──────────┬────────────┘   └───────┬───────┘  │
└─────────┼──────────────────────┼────────────────────────┼──────────┘
          │                      │                        │
          ▼                      ▼                        ▼
┌────────────────────────────────────────────────────────────────────┐
│               TransitLens Core (`src/transitlens`)                 │
│  1. ingest.py  : Zip-safety (zip-slip/bomb), SHA-256, schema check │
│  2. service.py : calendar.txt + calendar_dates.txt + >=24:00:00    │
│  3. diff.py    : Deterministic route/stop/trip/headway/churn diff  │
│  4. export.py  : Canonical JSON, CSV, RFC 7946 GeoJSON, HTML       │
│  5. models.py  : Stable Pydantic v2 typed contracts                │
└───────────────────────────────┬────────────────────────────────────┘
                                │
                                ▼
                     In-Memory DuckDB Engine
```

### Core Principle: AI Explains, Core Calculates
- Every metric, count, headway, coordinate, and distance is computed deterministically by `transitlens` in DuckDB/Python.
- Every output (`DiffReport`, GeoJSON `metadata`, MCP tool response) includes:
  - `schema_version`
  - `metric_disclaimer` (explicitly distinguishing **scheduled GTFS timetable service** from observed ridership or live operations)
  - `parameters` (exact resolved dates A & B, resolution mode, time window, distance thresholds)
  - `feed_a` & `feed_b` SHA-256 hashes, file lists, `feed_info.txt`, and pre-flight validation warnings
  - `ambiguities` (explicit `STOP_ID_CHURN_SUSPECTED`, `COORDINATE_OUT_OF_RANGE`, `UNSCHEDULED_DATE_WARNING`)

---

## 3. Typed Contracts & GeoQuery MCP Surface

### Read-Only MCP Tools (`src/geoquery_mcp/server.py`)
1. `list_available_feeds()` — lists `.zip` files in `TRANSITLENS_DATA_DIR`.
2. `inspect_gtfs_feed(feed_name)` — returns `FeedInspection` (counts, date bounds, overnight rows, invalid coords, SHA-256).
3. `diff_gtfs_summary(feed_a, feed_b, service_date?, day_type?, time_window_start?, time_window_end?)` — returns summary counts, provenance, parameters, and bounded ambiguities.
4. `query_route_changes(feed_a, feed_b, ..., status_filter?, limit<=200)` — returns top changed/added/removed routes sorted by `|trips_delta|`.
5. `get_stop_changes_geojson(feed_a, feed_b, ..., limit<=200)` — returns RFC 7946 `FeatureCollection` of changed stops with provenance metadata.

### Security Guardrails
- **No arbitrary SQL, no arbitrary filesystem reads, no URL fetching, no writes.**
- All feed names are resolved strictly inside `TRANSITLENS_DATA_DIR` (`Path.resolve().relative_to(root)`), rejecting `..`, absolute paths, and `http(s)://` URLs.
- ZIP ingestion enforces zip-slip rejection, max file count, max uncompressed bytes, and compression-ratio bomb checks.
- Hard upper cap (`MAX_RESPONSE_ITEMS = 200`) prevents unbounded LLM context dumps.
