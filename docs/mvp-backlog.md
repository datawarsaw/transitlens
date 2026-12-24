# Public MVP Backlog & Acceptance Criteria

Goal: genuine utility and adoption by transit analysts, civic data maintainers, and geospatial AI users.

---

## Milestone 1 — TransitLens deterministic GTFS diff core + CLI
- **Scope:**
  - Safe GTFS ZIP loader (zip-slip, zip-bomb, schema pre-flight, optional `MobilityData/gtfs-validator` JSON report ingestion).
  - Calendar + `calendar_dates` exception normalization (`exception_type` 1 & 2, `calendar_dates`-only feeds, representative weekday/saturday/sunday selection).
  - Overnight GTFS time support (`>= 24:00:00`) and optional peak/off-peak time windows.
  - Route & stop diffs: added/removed/changed/unchanged, trip counts, stop departures, average headways, stop displacement (m), explicit `STOP_ID_CHURN_SUSPECTED` warnings (never silently merged).
  - Canonical exports: JSON, `routes_diff.csv`, `stops_diff.csv`, RFC 7946 `stops_diff.geojson`.
  - Optional GTFS `shapes.txt` route-alignment GeoJSON diff (Phase 1.1).
- **Acceptance Criteria:**
  - Identical feed -> exact zero diff across all metrics.
  - Byte-for-byte reproducible JSON across repeated runs.
  - All offline unit/integration tests pass (`pytest`), covering exceptions, overnight times, invalid ZIPs, invalid coords, and ID churn.
  - Real-world HSL GTFS feed (`>1M` stop_times rows) ingests and diffs in `< 15s` on a standard laptop.

## Milestone 2 — GeoQuery MCP read-only spatial analytical tools
- **Scope:**
  - Read-only FastMCP server (`geoquery-mcp`) exposing typed, bounded tools over `transitlens` core.
  - Strict `TRANSITLENS_DATA_DIR` allowlist, path-traversal & URL rejection, response caps (`<= 200` items), provenance + disclaimer on every response.
  - Optional DuckDB Spatial bounding-box filter (`bbox=[min_lon, min_lat, max_lon, max_lat]`) on stop/route queries.
- **Acceptance Criteria:**
  - Automated MCP client tests verify tool schemas, deterministic outputs, path-traversal blocking, and limit enforcement.
  - Tested end-to-end with an MCP client (e.g. Claude Desktop / Antigravity / Cursor) asking analytical questions and verifying zero hallucinated numbers.

## Milestone 3 — Map and report demo using public GTFS
- **Scope:**
  - Interactive local HTML map + report (MapLibre GL JS / Leaflet optional when online, with clean offline fallback) visualizing stop/route service changes from the core's GeoJSON/JSON bundle.
  - Primary public demo: **Helsinki Region Transport (HSL)** GTFS (CC BY 4.0) with explicit attribution, feed SHA-256, and date provenance.
  - Secondary candidate (Warsaw ZTM) only if license/attribution terms are verified cleanly.
- **Acceptance Criteria:**
  - Reproducible script fetches/processes public HSL feed and outputs verified map + report with zero live-ridership claims.
  - Web UI QA verified via Chrome DevTools MCP (desktop & mobile viewports, keyboard navigation, console-error free, contrast).

## Milestone 4 — Release Gate: OSS readiness, license, independent QA and distribution
- **Scope:**
  - **Code license decision:** Recommend **Apache-2.0** (matches MobilityData `gtfs-validator` / `gtfs-diff`, includes explicit patent grant) or **MIT** (matches DuckDB / `gtfs-kit`). Pending user approval.
  - Documentation: quickstart README, CLI examples, MCP setup guide, data-contract schema docs, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, GitHub issue/PR templates.
  - CI workflow (GitHub Actions): `pytest`, `ruff` lint/format, `mypy` typecheck, wheel build check across Linux/Windows/macOS.
  - Secret & private-data audit (confirm zero proprietary, private, or personal artifacts).
  - PyPI packaging (`uv build`) and v0.1.0 release checklist.
- **Acceptance Criteria:**
  - Independent QA pass (separate reviewer/agent) with zero critical/high findings.
  - User explicitly approves license, public repository creation, and v0.1.0 release.

---

## Key Risks & Mitigations
1. **Stop/Route ID churn between agency feed versions:** Mitigated by keeping IDs strictly separate and surfacing `STOP_ID_CHURN_SUSPECTED` warnings with exact meter distances instead of silent heuristic merging.
2. **Large metropolitan GTFS feeds (`stop_times.txt` > 5M rows):** Mitigated by DuckDB columnar ingestion and SQL aggregation rather than Python row loops or full-table Pandas loads.
3. **Dataset license contamination (CC BY 4.0 vs ODbL):** Mitigated by consuming pure official GTFS feeds (HSL CC BY 4.0) directly and keeping all test fixtures 100% synthetic.
4. **LLM overclaiming scheduled service as ridership:** Mitigated by embedding `metric_disclaimer` in every JSON, GeoJSON, HTML, and MCP tool response.
