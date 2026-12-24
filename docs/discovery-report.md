# TransitLens & GeoQuery MCP — Discovery & OSS Landscape Report

**Date:** 2026-12-24  
**Status:** Discovery complete; bounded local spike verified.

---

## 1. Executive Decision: **BUILD (with targeted reuse)**

There is a **genuine, underserved gap** in the open-source mobility/GIS ecosystem:

> **No actively maintained, permissively licensed Python library/CLI + read-only MCP exists to compare two GTFS Schedule versions for an explicit service date or day-type, compute deterministic scheduled service/frequency/stop/route deltas with explicit ID-churn ambiguity handling, export reproducible source-linked JSON/CSV/GeoJSON + maps, and expose those deterministic calculations safely to AI assistants.**

### Reuse vs. Build Recommendation
- **Build (`transitlens` + `geoquery-mcp`):** Deterministic two-feed GTFS analytical diff core (Python + DuckDB), CLI, static map/report exporter, and bounded read-only MCP layer.
- **Reuse:**
  - **DuckDB** (MIT) for embedded high-speed relational/spatial SQL over large `stop_times.txt` tables without GDAL/PROJ native install friction.
  - **MobilityData `gtfs-validator`** (Apache-2.0, Java) as an optional upstream integration for full 100+ rule GTFS spec compliance (rather than reimplementing full GTFS validation; TransitLens includes lightweight zero-JVM zip-safety and structural pre-flight checks).
  - **Official `mcp` Python SDK** (MIT) for `GeoQuery MCP`.
  - **MobilityData `gtfs-diff` spec** (Apache-2.0) as an optional future export adapter for raw syntactic CSV/JSON row diffs (orthogonal to our date-normalized scheduled service analytics).
- **Why not contribute upstream instead?**
  - `MobilityData/gtfs-validator` (Java) is strictly a single-feed spec validator.
  - `MobilityData/gtfs-diff` is a low-level syntactic file/column/row diff specification (Elixir reference impl in `etalab/transport-site`), not a date-normalized scheduled service, headway, or spatial analytics engine.
  - `interline-io/transitland-lib` (Go) is **GPLv3 / commercial dual-licensed** and—contrary to secondary web summaries—**does not contain a `diff` subcommand** in `cmds/` (verified directly in GitHub `cmds/`).
  - `araichev/gtfs_kit` (moved from GitHub to Codeberg) is single-feed Pandas/GeoPandas analysis with heavy native GIS dependencies.

---

## 2. Primary-Source OSS Landscape Matrix (Verified 2026-12-24)

| Project | Repo / Source | Stars | License | Language | Last Push | Primary Capability | Gap Relative to TransitLens / GeoQuery |
|---|---|---:|---|---|---|---|---|
| **MobilityData GTFS Validator** | `MobilityData/gtfs-validator` | 437 | Apache-2.0 | Java | 2026-12-23 | Canonical static GTFS spec compliance validator | Single-feed validation only; no two-feed diff or service analytics. **Reuse optionally.** |
| **MobilityData GTFS Diff** | `MobilityData/gtfs-diff` | 12 | Apache-2.0 | Spec (Elixir ref) | 2026-11-09 | Spec (v1 CSV stable, v2 JSON draft) for file/column/row syntactic diffs | Tracks raw row/spelling edits; no calendar normalization, headways, spatial deltas, or MCP. |
| **Transitland Lib** | `interline-io/transitland-lib` | 53 | **GPLv3 / Commercial dual** | Go | 2026-12-24 | Feed copy, extract, merge, validate, sync, DMFR | No `diff` command in `cmds/`; GPLv3 dual-license; Go ecosystem. |
| **gtfs-kit** | `codeberg.org/araichev/gtfs_kit` (PyPI `14.3.0`) | N/A (Codeberg) | MIT | Python | Active (2026) | Single-feed Pandas/GeoPandas stats, slicing, mapping | Single-feed only; no deterministic two-feed diff contract, ID-churn ambiguity, or MCP. |
| **partridge** | `remix/partridge` | 186 | MIT | Python | 2023-12-03 | Forgiving Pandas GTFS reader with dependency graph | Effectively unmaintained (no pushes since Dec 2023); reader only. |
| **gtfs_functions** | `Bondify/gtfs_functions` | 141 | MIT | Python | 2025-10-27 | Single-feed frequency/speed/segment GeoPandas viz | Single-feed; GeoPandas dependency; no feed-vs-feed diff or MCP. |
| **tidytransit** | `r-transit/tidytransit` | 174 | GPL-2/3 | R | 2026-10-27 | R single-feed GTFS analysis & frequency | R ecosystem; GPL; single-feed focus. |
| **gtfstools** | `ipea/gtfstools` | 58 | MIT | R | 2026-11-09 | R GTFS editing & analysis | R ecosystem; no two-feed diff or MCP. |
| **gtfs-zone-diff** | `gtfs-zone/gtfs-zone-diff` | 0 | **AGPL-3.0** | TypeScript | 2026-12-23 | Browser UI comparing two GTFS feeds file/entity-wise | AGPL-3.0; browser-only; no Python/SQL CLI, reproducible batch exports, or MCP. |
| **gtfs-to-geojson** | `BlinkTagInc/gtfs-to-geojson` | 158 | MIT | JS | 2026-12-22 | Single-feed GTFS -> GeoJSON | No diffing, no service/frequency analytics. |
| **r5py** | `r5py/r5py` | 197 | GPLv3 / MIT | Python | 2026-09-20 | Multimodal routing & travel-time accessibility | Routing/accessibility engine; orthogonal to GTFS schedule version diffing. |
| **OpenTripPlanner** | `opentripplanner/OpenTripPlanner` | 2,808 | LGPL-3.0 | Java | 2026-12-23 | Production trip planner (GTFS + OSM) | Routing engine, not an analytical diff tool. |
| **DuckDB Spatial** | `duckdb/duckdb-spatial` | 730 | MIT | C/C++ | 2026-11-25 | Embedded spatial SQL engine for DuckDB | General GIS primitive; **ideal foundation to build on.** |
| **transit-mcp** | `Aarekaz/transit-mcp` | 6 | MIT | TypeScript | 2026-12-12 | Live passenger departures, alerts, trip planning (US cities) | Consumer live-transit lookup, not version-diff analytics. |
| **gtfs-mcp** | `jdamcd/gtfs-mcp` | 5 | MIT | TypeScript | 2026-11-15 | Passenger queries over GTFS/GTFS-RT ("next train") | Live/single-feed lookup; no version diff, provenance, or spatial delta tools. |
| **qgis_mcp** | `jjsantos01/qgis_mcp` | 1,196 | Unspecified | Python | 2025-10-01 | Remote-control QGIS Desktop GUI & PyQGIS via socket | Requires Desktop QGIS; executes arbitrary PyQGIS; unsafe/heavy for read-only analytical MCP. |
| **geo-mcp-servers** | `sparkgeo/geo-mcp-servers` | 283 | MIT | Registry | 2026-12-23 | Curated registry of geospatial MCP servers | Confirms high ecosystem interest in Geo MCPs, with no deterministic GTFS-diff MCP listed. |

---

## 3. Target Audience & Real-World Use Cases

1. **Transit planners & civic data maintainers:** Audit agency timetable updates before publishing ("Which routes lost evening trips? Which stops moved or churned IDs?").
2. **Transport researchers & journalists:** Reproducibly quantify scheduled service cuts/expansions between seasonal timetables with auditable SHA-256 provenance and GeoJSON maps.
3. **AI-assisted mobility analysts (via GeoQuery MCP):** Ask natural-language questions ("Summarize top 10 routes with reduced weekday frequency and export affected stops") where the LLM invokes typed, bounded, read-only tools and explains exact SQL-computed numbers without ever inventing metrics or geometries.

---

## 4. Public Dataset License Verification

| Candidate Feed | Source | License | Caveats & Attribution |
|---|---|---|---|
| **Helsinki Region Transport (HSL)** *(Primary demo)* | `https://infopalvelut.storage.hsldev.com/gtfs/hsl.zip` (Mobility Database `mdb-865`) | **CC BY 4.0** (official HSL Open Data) | Official static GTFS is CC BY 4.0 (attribution: *Helsinki Region Transport (HSL)*). Note: Digitransit routing stacks combine HSL GTFS with OSM (**ODbL**), so TransitLens must consume the pure HSL GTFS ZIP directly without mixing ODbL derivatives unless explicitly attributed. |
| **Warsaw ZTM** *(Secondary candidate)* | Official ZTM terms (*Zasady udostępniania danych*) or community `mkuran.pl/gtfs/warsaw.zip` | Custom ZTM terms / Community feed **CC0-1.0** with **OSM ODbL** stop shapes | Official ZTM lacks a standard CC SPDX identifier; community feed mixes OSM shapes (ODbL). Defer Warsaw until/unless attribution rules are confirmed for public demos. |

**No proprietary or private agency data is used anywhere.** All automated tests run 100% offline on synthetic fixtures.
