# TransitLens GTFS Builder (Local Web App)

A local-only Excel-to-GTFS Schedule builder that imports `.xlsx` timetable workbooks, runs built-in workbook validation, lets you inspect and fix cells across any sheet in memory, and exports a GTFS Schedule `.zip` with 6 or 7 files.

To convert a workbook without installing anything, see the [offline browser edition](offline/README.md), a single HTML file that can also map workbooks with other sheet and column names, read text-based PDF timetables, match stops to an existing GTFS feed, and update an existing feed.

## Quick Start (Windows)

From `C:\AI\transitlens`:

```cmd
builder\run.cmd
```

Or launch directly with Python 3.10 or later (after installing the dependencies below):

```powershell
python builder\server.py
```

The server binds strictly to `http://127.0.0.1:8765/` (automatically falling back to the next free localhost port if `8765` is busy). Open the printed URL in your browser.

### Dependencies

```powershell
python -m pip install -r builder\requirements.txt
```

The file pins `openpyxl`, its `et_xmlfile` dependency, and `tzdata`. Windows has no system timezone database, so without `tzdata` a valid value such as `Europe/Paris` is rejected. From a full checkout, `uv sync --locked --extra builder` installs the same versions. The HTTP server uses Python's standard library (`http.server`) and the frontend uses vanilla HTML, CSS, and JavaScript with no external CDN assets.

## Workbook Schema

Workbooks must contain 5 sheets in exact order with exact Row 1 headers. Two optional sheets, `Trips` and `Calendar`, may follow in that order.

1. **Agency** (`agency.txt`): `agency_id`, `agency_name`, `agency_url`, `agency_timezone`
2. **Stops** (`stops.txt`): `stop_id`, `stop_name`, `stop_lat`, `stop_lon`
3. **Routes** (`routes.txt`): `route_id`, `route_short_name`, `route_type` (`3`, bus). More than one route needs the `Trips` sheet.
4. **Service dates** (`calendar_dates.txt`): `service_id`, `date` (`YYYYMMDD`), and optionally `exception_type`
5. **Times** (`trips.txt` + `stop_times.txt`): `Stop ID`, `Stop`, `Trip 01`, `Trip 02`, ... (one column per trip; supports `>24:00` overnight times and preserves leading zeros in IDs)

6. **Trips**, optional (`trips.txt`): `Trip`, `route_id`, `service_id`
7. **Calendar**, optional (`calendar.txt`): `service_id`, `monday` to `sunday` (one column per day), `start_date`, `end_date`

Workbooks with only the 5 required sheets work as before and export the same bytes: one route, one service, one `Times` row per stop.

### Routes, Services and Calendars

- **Trips** assigns a route and a service to each trip column in `Times`. Every trip needs exactly one row, in any order.
- **Calendar** has one row per service. Each day is `1` (runs) or `0`. The end date is included.
- **Service dates** adds or removes single days. In `exception_type`, `1` adds the date and `2` removes it. If the column exists, every row needs a value; without it, every date is added. A date can be removed only from a service that has a `Calendar` row. With a `Calendar` sheet, `Service dates` may contain only its header row.

### Skipped Stops and Loops

- **Skipped stop**: enter `-` (a hyphen) in `Times` when a trip does not serve that row. An empty cell is still an error, so a forgotten time is not mistaken for a skipped stop. Each trip must serve at least 2 rows.
- **Loop**: with the `Trips` sheet, a stop may have several rows in `Times`, for example at the start and the end of a circular trip.

### Sample Workbooks

- `Demo.xlsx` (`/Demo.xlsx`): Route `07` sample containing 2 intentional validation errors (`Times!D3` out-of-order time and `Times!A4` unknown stop ID `999`) to walk through validation, cell editing, and re-validation.
- `Example.xlsx` (`/Example.xlsx`): Valid reference workbook that passes built-in checks and exports directly.
- `Network.xlsx` (`/Network.xlsx`): Valid synthetic network with 2 routes, a weekly calendar with exceptions, skipped stops, loops and an overnight trip. It exports 7 files and shows warnings on purpose.

## Downloads

- **Corrected workbook** (`Download corrected .xlsx`): available once you have made an edit, even while errors remain. Every cell is stored as literal text, so IDs keep leading zeros, times such as `24:10` stay as typed, and values starting with `=` are not formulas. Formatting from the original workbook is not kept. Importing the file again gives the same data and a byte-identical ZIP. Text that Excel cannot store unchanged, such as control characters or `_x0041_`, is refused with an error.
- **GTFS ZIP** (`Download ZIP`): available only when no validation errors remain.

File names include the source workbook name and a short content hash:

- `demo-corrected-<hash>.xlsx`
- `transitlens-demo-07-<hash>.zip` (workbook name, then route short name, or for example `2-routes` when there are several)

Different content gets a different name. The same workbook name and content always give the same name.

### Unsaved Edits

Edits exist only in the open browser tab and are lost when it closes. Only downloading the corrected workbook marks them as saved; downloading the ZIP does not. With unsaved edits, the app asks before you reset, load another workbook, or revert all edits, and the browser asks before a reload or close. Nothing is recovered after a crash.

## Compare Service Counts (Optional)

The **Export ZIP** step can compare the current workbook, including your edits, with a previous version. Choose a GTFS `.zip` or a valid Builder `.xlsx` as the previous version, choose one service date, and select **Compare**.

The result shows the previous count, the current count and the change for trips, departures, stops served and routes running on that date. It then lists each route and stop whose number of departures changed.

- **Only service counts are compared.** A retimed trip may show no change, so "no change" does not mean that the timetables are identical. Times, stop order and other details are not reported.
- **A departure is one stop time.** Every stop that a trip serves counts, including its last stop. Skipped stops do not count.
- **Frequency-based trips are expanded.** If the previous GTFS ZIP has `frequencies.txt`, each repeated run counts as a trip, whatever `exact_times` says. The original trip is not counted as well.
- **One version may have no service on the date.** The app then shows a warning, because all service in the other version appears as a change. The suggested date is the first one on which the current workbook runs trips; removed dates are skipped. It may be outside the previous version's service period.
- **Routes and stops are matched by ID.** Renumbering an ID can show as service removed from one ID and added to another.
- **Results never go stale.** Editing a cell, or choosing another file or date, clears the result. Loading another workbook also clears the chosen file and date.
- **Export does not depend on it.** Both downloads work without a comparison, and while one is running or after one fails.

The comparison uses the TransitLens diff engine from this checkout, which needs more packages than the rest of the Builder:

```powershell
python -m pip install -r builder\requirements-impact.txt
```

From a full checkout, `uv sync --locked --extra builder` installs everything the Builder and the comparison need, so no separate step is required. If they are missing, only the comparison is unavailable and the app shows this command.

## Limits

The import screen shows these limits:

| Limit | Value |
|---|---|
| `.xlsx` file size | 8 MiB |
| Data rows per sheet | 10,000 |
| Trips | 128 |
| Cells in total | 150,000 |
| Characters per cell | 4,096 |

A previous version chosen for a comparison may be up to 8 MiB. As a GTFS ZIP it may hold up to 200 files and expand to no more than 128 MiB. One comparison runs at a time and stops after 60 seconds.

A workbook must also expand to no more than 24 MiB, and its text must fit in a 10 MiB JSON request. The editor draws every row of a sheet, so sheets near these limits may be slow. It changes cell values only: add or remove sheets, columns and rows in Excel, then import again.

## Local Security & Privacy Guarantees

- **Localhost only**: Binds only to `127.0.0.1` and validates the `Host` header.
- **No lasting copies of your data**: Uploaded `.xlsx` files, cell edits, and generated files are held only in memory by the server, except during a comparison. A comparison writes both versions to local temporary files and deletes them when it ends. If the server is killed during a comparison, these files can remain in the system temporary folder. Your browser saves the files you choose to download. Original `.xlsx` files on disk are never modified.
- **Whitelisted static files**: Only `/`, `/index.html`, `/styles.css`, `/app.js`, `/Demo.xlsx`, `/Example.xlsx`, and `/Network.xlsx` are served. Source files (`server.py`, `engine.py`, tests) return `404`.
- **Cross-origin rejection**: Non-local `Origin` headers, cross-site `Sec-Fetch-Site` API requests, and `OPTIONS` preflight requests are rejected with `403 Forbidden`.
- **Request size limits**: `.xlsx` uploads are capped at 8 MiB and JSON API payloads at 10 MiB (`413 Payload Too Large` when exceeded). A rejected request body is discarded without being kept, up to 20 MiB or about 1 second.
- **No external CDN**: All CSS, JS, and vector icons are served locally with a strict `Content-Security-Policy`.

## Validation Scope & Limitations

- Built-in validation checks run locally via `builder/engine.py` and block ZIP export until every error is fixed.
- Warnings never block export. They flag allowed but unusual data: a stop at `0,0`, a service date or calendar end in the past, a trip with the same time at every stop, a date that changes nothing, an unused route or service, a `Times` row that every trip skips, or a stop served twice in a row. If the warning check fails, the app says so and export still works.
- **External MobilityData GTFS Validator is not bundled and is not run automatically.** The UI explicitly labels MobilityData GTFS Validator as **Not run**. To verify full GTFS specification compliance, run the downloaded `.zip` through the MobilityData GTFS Validator separately.

## Running Tests

```shell
uv sync --locked --extra dev
uv run --no-sync pytest builder -v
```

## Release QA

`scripts/qa_builder.py` checks `Europe/Paris` against the `tzdata` package, exports `Example.xlsx` and a corrected `Demo.xlsx`, inspects both ZIPs with the TransitLens core, and runs a pinned MobilityData GTFS Validator that must report zero errors. It needs Java 17 or later and the [9.0.1 CLI jar](https://github.com/MobilityData/gtfs-validator/releases/tag/v9.0.1), whose SHA-256 it verifies.

```shell
uv run --no-sync python scripts/qa_builder.py --out-dir out/builder-qa --validator-jar gtfs-validator-9.0.1-cli.jar
uv run --no-sync python scripts/qa_network.py --out-dir out/network-qa --validator-jar gtfs-validator-9.0.1-cli.jar
```

`scripts/qa_network.py` does the same for `Network.xlsx`. It also checks loops, skipped stops and repeatable exports, and compares regular dates with the removed and added ones.

Each output directory must be new or empty. It receives the ZIPs, the validator reports, and a `manifest.json` with SHA-256 hashes. CI runs both scripts on Linux and Windows with Python 3.10 and 3.12.
