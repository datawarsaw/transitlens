# TransitLens GTFS Builder (Local Web App)

A local-only Excel-to-GTFS Schedule builder that imports `.xlsx` timetable workbooks, runs built-in workbook validation, lets you inspect and fix cells across any sheet in memory, and exports a 6-file GTFS Schedule `.zip`.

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

Workbooks must contain 5 sheets in exact order with exact Row 1 headers:

1. **Agency** (`agency.txt`): `agency_id`, `agency_name`, `agency_url`, `agency_timezone`
2. **Stops** (`stops.txt`): `stop_id`, `stop_name`, `stop_lat`, `stop_lon`
3. **Routes** (`routes.txt`): `route_id`, `route_short_name`, `route_type`
4. **Service dates** (`calendar_dates.txt`): `service_id`, `date` (`YYYYMMDD`, one or more explicit dates)
5. **Times** (`trips.txt` + `stop_times.txt`): `Stop ID`, `Stop`, `Trip 01`, `Trip 02`, ... (one row per stop, one column per trip; supports `>24:00` overnight times and preserves leading zeros in IDs)

### Sample Workbooks

- `Demo.xlsx` (`/Demo.xlsx`): Route `07` sample containing 2 intentional validation errors (`Times!D3` out-of-order time and `Times!A4` unknown stop ID `999`) to walk through validation, cell editing, and re-validation.
- `Example.xlsx` (`/Example.xlsx`): Valid reference workbook that passes built-in checks and exports directly.

## Local Security & Privacy Guarantees

- **Localhost only**: Binds only to `127.0.0.1` and validates the `Host` header.
- **No disk persistence of uploads**: Uploaded `.xlsx` files, in-memory cell edits, and exported ZIP bytes stay strictly in RAM. Original `.xlsx` files on disk are never modified.
- **Whitelisted static files**: Only `/`, `/index.html`, `/styles.css`, `/app.js`, `/Demo.xlsx`, and `/Example.xlsx` are served. Source files (`server.py`, `engine.py`, tests) return `404`.
- **Cross-origin rejection**: Non-local `Origin` headers, cross-site `Sec-Fetch-Site` API requests, and `OPTIONS` preflight requests are rejected with `403 Forbidden`.
- **Request size limits**: `.xlsx` uploads are capped at 8 MiB and JSON API payloads at 10 MiB (`413 Payload Too Large` when exceeded).
- **No external CDN**: All CSS, JS, and vector icons are served locally with a strict `Content-Security-Policy`.

## Validation Scope & Limitations

- Built-in validation checks run locally via `builder/engine.py` and block ZIP export until every error is fixed.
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
```

The output directory must be new or empty. It receives the ZIPs, the validator reports, and a `manifest.json` with SHA-256 hashes. CI runs the same script on Linux and Windows with Python 3.10 and 3.12.
