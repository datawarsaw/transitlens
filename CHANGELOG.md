# Changelog

All notable changes to TransitLens & GeoQuery MCP are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1rc1] - 2026-12-31 (local candidate)

### P16 preview candidate
- Combine the accepted P15.5 Builder stack with current main. Keep the offline file byte-identical.
- Use the agency timezone for date warnings and reject malformed Unicode in local API requests.
- Label snapshot comparisons and stage WDS assets after verified main CI.
- Add browser round trips, large imports and a synthetic operator trial.
- Keep `node_modules`, pytest scratch and local output out of the sdist, the wheel and git. Check the built files in CI and smoke-test the CLI and all seven MCP tools from the wheel.
- Replace the WDS `page_build` trigger with a bounded wait for the expected Pages revision. Publish only through the `production` environment, verify bytes, security headers and the https redirect, and roll back on failure. `WDS_ENABLED` stays unset.
- Add a Content-Security-Policy for the WDS report and landing page. Landing page links stay on GitHub Pages.
- Run the browser regression in Chromium, Firefox and WebKit on desktop, narrow and phone profiles, by keyboard alone, across timezones, with invalid and oversized input, and with 149,564 cells under a time limit. Upload reports when a job fails.
- Tests: 225 pytest tests and 193 subtests (from 212 and 193), 239 Node tests (unchanged).

### Documentation
- Clarify stable release (`v0.1.0` on `main` and PyPI) vs. unmerged offline GTFS Builder development preview (`#1`–`#22` and WDS preview).
- Document primary maintainership, support expectations, minimal 30–90 day roadmap, and this changelog.
- Update the project landing page link in `README.md` now that GitHub Pages `/home/` is live.

## [0.1.0] - 2026-12-24

[GitHub Release](https://github.com/datawarsaw/transitlens/releases/tag/v0.1.0) · [PyPI](https://pypi.org/project/transitlens/0.1.0/)

### Added
- Full GTFS `frequencies.txt` headway expansion in DuckDB.
- Feed A vs. Feed B route geometry comparison (`shapes.txt` detour detection >= 25 m with 500-vertex decimation).
- Spreadsheet-safe CSV exports with formula-injection neutralization (and `--raw-csv` opt-out) plus friendly CLI error handling.
- Read-only `geoquery-mcp` server with 7 typed tools, WGS84 bounding-box filtering, structured `ToolError` handling, and 256-char untrusted text truncation.
- Live interactive Helsinki HSL schedule diff demo on GitHub Pages (CC BY 4.0) and weekly HSL refresh workflow.
- Project landing page (`site/index.html`), MCP client setup guide (`docs/mcp-guide.md`), and PyPI publishing workflow.

### Verified
- 33/33 offline unit and security tests passing on Linux and Windows (Python 3.10 and 3.12), plus isolated wheel build and smoke test in CI.

## [0.1.0a0] - 2026-12-24

[GitHub Release](https://github.com/datawarsaw/transitlens/releases/tag/v0.1.0a0)

### Added
- Initial public alpha of the deterministic GTFS Schedule version-diff engine, CLI, offline HTML report, and read-only GeoQuery MCP server.

[Unreleased]: https://github.com/datawarsaw/transitlens/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/datawarsaw/transitlens/compare/v0.1.0a0...v0.1.0
[0.1.0a0]: https://github.com/datawarsaw/transitlens/releases/tag/v0.1.0a0
