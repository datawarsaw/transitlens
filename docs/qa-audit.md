# Independent QA audit

**Date:** 2026-12-24
**Scope:** `src/transitlens/`, `src/geoquery_mcp/`, packaging metadata, docs and the smoke script
**Verdict:** not ready for a public release. No critical findings, but four high ones. The release gate in `docs/mvp-backlog.md` requires zero critical and high findings.

| Severity | Count | Meaning here |
|---|---:|---|
| Critical | 0 | Code execution, or reading or writing files outside the allowed location |
| High | 4 | Realistic denial of service or credential exposure, materially wrong results, or a broken install |
| Medium | 9 | Limited security impact, a misleading result, or a legal or privacy task before release |
| Low | 6 | Hardening, usability and maintenance |

The basics are sound: we found no way to write outside the extraction directory, inject SQL, or read a feed outside the data directory. The main risks are resource use, Windows network paths, and results that are wrong without a warning.

## How this was checked

We read all the source, then tested suspected problems with small synthetic feeds on Windows 11, Python 3.10, `duckdb` 1.5.6 and `mcp` 2.3.0. "Reproduced" means we saw the behaviour. "By inspection" means we read it in the code only. The 15 existing tests pass on Python 3.10 and 3.12.

The source was being edited during the audit. Line numbers refer to this revision (first 12 characters of each file's SHA-256):

| File | SHA-256 | File | SHA-256 |
|---|---|---|---|
| `geoquery_mcp/server.py` | `cc590fd947f2` | `transitlens/ingest.py` | `cc279e6c9f18` |
| `transitlens/cli.py` | `721bbed0f235` | `transitlens/service.py` | `9a49ef13bc47` |
| `transitlens/diff.py` | `69669634bc9d` | `transitlens/shapes.py` | `a4d47e975dd4` |
| `transitlens/export.py` | `dee9978ea38e` | `transitlens/web_report.py` | `39a9aa0d192c` |

## High

### H1. A tiny pair of feeds can exhaust memory and CPU

**Where:** `src/transitlens/diff.py:585-610`; the pairs are also all written to HTML at `src/transitlens/web_report.py:34-37`
**Status:** reproduced

Every removed stop is compared with every added stop, and each nearby pair creates a warning object. If all the stops share one location, the number of warnings is the product of the two counts. The MCP response cap applies only after they have all been built.

| Stops replaced | Size of each ZIP | Warnings | Time | Peak Python memory |
|---:|---:|---:|---:|---:|
| 300 | 7 KB | 90,000 | 4 s | 86 MB |
| 600 | 12 KB | 360,000 | 14 s | 342 MB |
| 1,200 | 22 KB | 1,440,000 | 63 s | 1,365 MB |

Times include memory-tracing overhead. The ZIP checks do not help, because the input is small. A legitimate feed that renumbers all its stops also pays for the full pairwise loop.

**Fix:** use a spatial grid to find nearby stops, keep only the nearest few matches per removed stop, and cap the total with a count of what was left out. Test with several thousand stops at one location.

### H2. On Windows, a feed name can make the MCP server contact another machine

**Where:** `src/geoquery_mcp/server.py:46-53`
**Status:** reproduced up to the network call, which the test blocked

`resolve_safe_feed_path` joins and resolves the name before it checks that the result is inside the data directory. With a name such as `\\host\share\x.zip`, the join discards the data directory, and `resolve()` asks Windows to open the remote path. The name is rejected only afterwards.

Someone who can influence tool arguments, for example through prompt injection, could trigger an outbound file-sharing connection. Windows may then send the user's NTLM credentials. It also breaks the promise that the server makes no network requests. No remote file is read.

**Fix:** validate the text before any filesystem call. Accept a plain file name only: reject `/`, `\`, `:`, null bytes and anything that does not end in `.zip`. `list_available_feeds` returns only top-level names, so nothing is lost. Keep the containment check for symbolic links, and test that `resolve()` is never reached for a UNC name.

### H3. Frequency-based service is ignored without a warning

**Where:** `src/transitlens/ingest.py:28-33` and `235-374`; counts at `src/transitlens/diff.py:196-217`
**Status:** reproduced

In GTFS, `frequencies.txt` turns one trip into many departures. The file is never loaded. Adding a rule that ran a trip every 10 minutes from 06:00 to 22:00 gave a trip change of 0, a departure change of 0, and no warning.

For feeds that use this file, trips, departures and headways can be badly wrong while the report presents them as exact. That undermines the project's main promise.

**Fix:** before release, add a prominent warning when an active trip appears in `frequencies.txt`, and state the limit in the README. Then expand frequencies in the core.

### H4. The declared minimum dependency versions do not work

**Where:** `pyproject.toml:12-14`; `src/geoquery_mcp/server.py:17`; `src/transitlens/ingest.py:213`; `src/transitlens/shapes.py:35,74`
**Status:** reproduced

| Installed | Allowed by metadata | Result |
|---|---|---|
| `mcp` 1.30.0 | Yes (`>=1.2.0`) | Server fails to import: no module `mcp.server.mcpserver` |
| `duckdb` 1.1.0 | Yes (`>=1.1.0`) | Every feed load fails: `strict_mode` is not a known option |
| `duckdb` 1.2.0 with `mcp` 2.0.0 | Yes | All 15 tests pass |

A fresh install picks new versions and works. An environment that already holds `mcp` 1.x installs without complaint, then fails.

**Fix:** require `duckdb>=1.2.0` and `mcp>=2.0.0,<3`. Add a CI job that installs the lowest allowed versions (`--resolution lowest-direct`). `pydantic` 2.7.0 was not tested.

## Medium

### M1. Resource limits have gaps

**Where:** `src/transitlens/ingest.py:119-124`, `136-147`; `src/transitlens/diff.py:63` and the connection in `compare_feeds`; `src/transitlens/shapes.py:23`
**Status:** reproduced for the archive; by inspection for the rest

- The ratio check skips members of 1 MB or less. A 206 KB archive expanded to 190 MB, about 920 times.
- Every `.txt` member is extracted, including ones that are never read.
- The 1.5 GB limit is per feed, so a comparison can write about 3 GB. `get_route_shapes_geojson` extracts the feeds again.
- DuckDB runs with its defaults. On the test machine that meant a 50 GB memory limit and 16 threads. Spill files go to `.tmp` in the current directory.

**Fix:** check the ratio for the whole archive, extract only known GTFS files, and set `memory_limit`, `threads` and `temp_directory`. As defence in depth, turn off extension auto-install and lock the configuration once loading is finished.

### M2. MCP responses are capped by item count, not size, and pass feed text to the model

**Where:** `src/geoquery_mcp/server.py:75-79`, `100-109`, `222-246`; `src/transitlens/shapes.py:77-103`; `src/transitlens/ingest.py:161-176`
**Status:** reproduced

- `get_route_shapes_geojson` limits routes, not points. One route with 200,000 points produced 3.8 MB of JSON.
- A `feed_info.txt` value of 116,000 characters came back whole.

These fields, and stop and route names, are attacker-controlled text that reaches the model. They can carry instructions as well as fill its context.

**Fix:** cap points per shape and in total, and report any simplification. Truncate strings, for example at 256 characters. Set a final byte limit per response, and say in the tool descriptions that feed text is untrusted.

### M3. Date options are silently ignored

**Where:** `src/transitlens/diff.py:358-370`; `src/transitlens/cli.py:77`; `src/geoquery_mcp/server.py:93-98`
**Status:** reproduced for the CLI; by inspection for MCP

- `--date-a 2026-05-01` alone compared 2026-06-02 on both sides.
- `--date-b` alone did the same.
- `--date` with `--date-a` ignored `--date-a`.
- In the MCP tools, `day_type` is ignored when `service_date` is also given.

The resolved dates are in the output, but the user gets no hint that their choice was dropped.

**Fix:** add a `DiffConfig` validator that rejects one-sided and conflicting dates, so the CLI, API and MCP tools all behave the same way.

### M4. Bad input data gives raw errors, and one bad row can stop everything

**Where:** `src/transitlens/ingest.py:137`, `190-217`, `231-232`, `359-369`; `src/transitlens/diff.py:149-159`; `src/transitlens/service.py:38-43`, `65-67`
**Status:** reproduced

| Input | Result |
|---|---|
| One departure time of `999999999:00:00` | DuckDB `OutOfRangeException` |
| Calendar end date `20261399` | `ValueError: month must be in 1..12` |
| Text that is not UTF-8 | `UnicodeDecodeError` or a DuckDB CSV error |
| Header `Agency_ID` instead of `agency_id` | DuckDB `CatalogException` |
| Encrypted ZIP | `RuntimeError` |
| Bad checksum or false size in a ZIP | `BadZipFile` instead of `ZipSafetyError` |

The CLI prints a traceback for each. DuckDB CSV errors also include the temporary path, which often contains the user name. With `mcp` 2.3.0 those details stay in the server log and do not reach the client.

**Fix:** convert these to `ZipSafetyError` or `GTFSSchemaError` with the file and row. Cap hours at a sensible value and use `BIGINT`. Skip isolated bad values with a counted warning. In the CLI, print one line and exit with a non-zero status.

### M5. CSV exports can run formulas in a spreadsheet

**Where:** `src/transitlens/export.py:83-168`
**Status:** reproduced in the file contents; not opened in a spreadsheet

Names and IDs are written unchanged. A stop named `=HYPERLINK("http://example.invalid")` and a route ID of `@SUM(1)` both appeared as is. Some spreadsheet programs treat such cells as formulas.

**Fix:** prefix text cells that start with `=`, `+`, `-`, `@`, tab or carriage return with an apostrophe. Leave numeric columns alone. Document this, or offer a raw option, because it changes the exported IDs.

### M6. Generated maps and reports do not credit the data source

**Where:** `src/transitlens/web_report.py:16-24`, `108`; `src/transitlens/export.py:55-67`; `src/transitlens/shapes.py:165-179`
**Status:** reproduced

Helsinki Region Transport (HSL) data is under CC BY 4.0. Anyone sharing output made from it must credit HSL, link the license and say the data was changed. The smoke script has the credit in a comment, but the HTML report and GeoJSON contain neither the publisher nor a license. They show only the ZIP file name.

**Fix:** include the publisher name and URL from `feed_info.txt`, add an option for license and attribution text, and show both in the HTML and GeoJSON. Do this before publishing an HSL demo. Suggested text:

> Contains data from Helsinki Region Transport (HSL), licensed under CC BY 4.0. Data was compared and aggregated by TransitLens.

### M7. A route that only changes its path is reported as unchanged

**Where:** `src/transitlens/shapes.py:117-133`; `src/transitlens/diff.py` route comparison; tool description at `src/geoquery_mcp/server.py:231`
**Status:** reproduced

`get_route_shapes_geojson` says it returns changed route alignments, but it never compares geometry. When only `shapes.txt` changed, the result was 0 changed routes and 0 features. For changed routes it returns the feed B path only, so the user cannot see what moved.

**Fix:** correct the description now: "representative feed B shape for routes whose schedule changed". Later, compare the shapes and return both.

### M8. Data problems change the numbers without a warning

**Where:** `src/transitlens/diff.py:125-166`, `203`, `287-296`
**Status:** reproduced

- **Duplicate `trip_id`:** one repeated row added 3 departures.
- **Duplicate `stop_id`:** the last row wins, which made an unchanged stop look moved.
- **Blank departure times:** GTFS allows these at intermediate stops. They count as departures normally but are dropped when a time window is set. The same feed gave 10 departures without a window and 9 with a window covering the whole day.

**Fix:** check for duplicate keys and warn. Choose one rule for blank times, apply it in both cases, and report how many rows it affected.

### M9. Docs contain private names and internal references

**Where:** `docs/discovery-report.md:4,69`; `docs/mvp-backlog.md:3-44`; `README.md:5,28`
**Status:** confirmed by search

The source code is clean, but the docs name two private organisations while stating that none of their data is used. They also contain internal tracker IDs and a local Windows path. The docs are included in the source distribution, so this would be published with the package.

**Fix:** replace the names with "no proprietary data is used", remove the tracker IDs, and use a generic example path. Consider leaving the discovery report and backlog out of the release. If the project is put into Git first, clean these files before the first commit so they never enter the history.

## Low

| ID | Finding | Where | Fix |
|---|---|---|---|
| L1 | Expected failures, such as a missing feed or rejected path, reach MCP clients only as "Error executing tool ...". Reproduced. | `src/geoquery_mcp/server.py:44-56` | Raise the SDK's `ToolError` with a safe message for expected failures |
| L2 | If `TRANSITLENS_DATA_DIR` is unset, the server exposes the ZIP names in its working directory, yet reports `data_dir_configured: true`. By inspection. | `src/geoquery_mcp/server.py:61,69` | Require the setting and fail at startup |
| L3 | Package metadata has no license field, and the README says the license is pending. | `pyproject.toml:5-15`; `README.md:5` | Add `license = "Apache-2.0"` and `license-files`; update the README |
| L4 | There is no lockfile, so CI results can change when a dependency is released. The smoke script imports `truststore`, which is only installed indirectly. | `pyproject.toml:11-20`; `scripts/smoke_hsl.py:14` | Commit `uv.lock` and use `--locked` in CI; declare `truststore` for development |
| L5 | After truncation, the stop GeoJSON still reports the original `feature_count`. The docs promise "no writes" although temporary files are written. | `src/geoquery_mcp/server.py:215-219`; `docs/architecture.md`, Security Guardrails | Update the count; reword the promise |
| L6 | `io` and `os` are imported but unused. The old HTML renderer runs only if a bundled module is missing, and it escapes script data less strictly than the new one. | `src/transitlens/ingest.py:7,9`; `src/transitlens/export.py:193-302` | Remove both |

The backlog also asks for linting, type checking and macOS in CI. The current workflow covers tests on Linux and Windows and a wheel check only.

## What held up

| Area | Result |
|---|---|
| Zip-slip | `..`, absolute paths, drive prefixes, backslashes and null bytes are rejected (`ingest.py`, `_validate_member_name`). Files are written under their base name only. |
| Zip bombs | A 50 MB member compressed about 1,000 times and an archive with 100,000 entries were both rejected. A false size header could not get past the limit. See M1 for the gaps. |
| SQL injection | None found. The linter flags 16 formatted queries. We checked each one: the inserted values are fixed schema names, fixed column names, integers, or temporary paths with quotes escaped. Service, route and shape IDs are bound as parameters. |
| Path traversal | `..`, absolute paths, URLs and reserved device names did not return a file outside the data directory. Symbolic links are resolved before the check (by inspection). See H2 for the network side effect. |
| HTML injection | Hostile names containing `<!--<script>` and `</script><img ...>` stayed inert in the report. The page inserts feed text with `textContent` and loads nothing remote. Checked in the file and the code, not in a browser. |
| Dangerous calls | No `eval`, `exec`, `pickle`, subprocess or network code in `src/`. Only the smoke script downloads anything. |
| Secrets and private data | No credentials, email addresses, personal paths or private organisation names in `src/`, `tests/` or `scripts/`. Test feeds are synthetic. Downloaded data and reports are ignored by Git and absent from the built packages. See M9 for the docs. |

## License review

This is an engineering review, not legal advice.

| Component | License | Compatible with Apache-2.0 distribution |
|---|---|---|
| `duckdb` 1.5.6 | MIT | Yes |
| `pydantic` 2.14.4 | MIT | Yes |
| `mcp` 2.3.0 | MIT | Yes |
| Other installed packages | MIT, MIT-0, BSD, Apache-2.0, PSF | Yes |

We read the license metadata of all installed packages and found no copyleft licenses. The project does not bundle these packages, so it has no notices to reproduce. That would change for a container or standalone executable.

HSL data is a separate matter: CC BY 4.0 covers the data and output made from it, not the code. No HSL data is included in the packages. Do not commit the feed or generated reports without the credit described in M6. We relied on the project's own record of the HSL license and did not check the publisher's current terms.

## Suggested order of work

1. **Before any public repository:** H1, H2, H4 and M9.
2. **Before a v0.1.0 release:** H3 (at least the warning), M1 to M8, L3 and L4.
3. **Afterwards:** L1, L2, L5 and L6.

The maintainers also need to turn on private vulnerability reporting and publish a conduct contact. `SECURITY.md` and `CODE_OF_CONDUCT.md` depend on both.

## Not covered

- Linux and macOS behaviour, and the CI workflow running on GitHub. Its steps were run locally on Windows only.
- The HTML report in a real browser, including accessibility.
- Known-vulnerability (CVE) scanning of dependencies.
- Fuzzing, and accuracy checks against another GTFS tool.
- A fresh run on the full HSL feed.
