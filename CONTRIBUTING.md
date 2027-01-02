# Contributing to TransitLens

Thanks for helping. Bug reports with a small synthetic feed, documentation fixes
and focused pull requests are all welcome. By taking part you agree to the
[Code of Conduct](CODE_OF_CONDUCT.md). Report vulnerabilities through
[SECURITY.md](SECURITY.md), not in a public issue.

## Design principles

1. **The core calculates, AI explains.** Every count, headway, distance and
   geometry comes from `src/transitlens`. An MCP client may describe those
   numbers. It must never be asked to compute, estimate or fill in one.
2. **Same input, same output.** The same feeds and parameters give the same
   bytes. Sort explicitly, break ties explicitly, and keep clocks, randomness
   and network state out of results.
3. **Show ambiguity.** Surface uncertain cases as an `AmbiguityWarning` or a
   validation warning. Do not merge IDs or drop data silently.
4. **Say where numbers come from.** Outputs carry feed hashes, resolved
   parameters and the scheduled-service disclaimer. Scheduled service is not
   ridership.
5. **Treat every feed as hostile.** Names, IDs and metadata are untrusted text,
   and archives may be malicious.
6. **Keep the MCP server read-only and bounded.** No arbitrary SQL, no URL
   fetching, no paths outside the data directory.

## Local setup

You need [uv](https://docs.astral.sh/uv/) and Python 3.10 or later.

```shell
uv sync --locked --extra dev
uv run --no-sync pytest
```

Behind a proxy that inspects TLS, add `--system-certs` to the `uv` command so it
uses your operating system's certificates.

Useful commands:

```shell
uv run pytest tests/test_mcp.py -v      # one file
uv run pytest -k overnight              # tests matching a name
uv run transitlens inspect feed.zip     # try the CLI
uv build                                # build the sdist and wheel
```

CI runs the core and builder tests on Linux and Windows with Python 3.10 and 3.12.
It also validates the builder's sample exports with the MobilityData GTFS Validator,
then builds the wheel and runs it from a clean environment. After changing
dependencies, run `uv lock` and commit `uv.lock`. `scripts/check_dist.py dist/*`
checks a build for stray files; a new top-level folder must be added to the sdist
list in `pyproject.toml`.

## Where things live

| Path | Responsibility |
|---|---|
| `src/transitlens/ingest.py` | ZIP checks, extraction, loading into DuckDB |
| `src/transitlens/service.py` | Calendars, exceptions, service dates, GTFS times |
| `src/transitlens/diff.py` | Inspection and the two-feed comparison |
| `src/transitlens/shapes.py` | Route geometry from `shapes.txt` |
| `src/transitlens/export.py`, `web_report.py` | JSON, CSV, GeoJSON and HTML output |
| `src/transitlens/models.py` | Typed data contracts |
| `src/geoquery_mcp/server.py` | Thin, read-only MCP layer over the core |
| `builder/` | Local Excel-to-GTFS web app; source checkout only, not in the wheel |
| `scripts/qa_builder.py`, `qa_network.py` | Builder release QA, see `builder/README.md` |

New calculations belong in `transitlens`, not in the MCP server or the report.

## Tests and data

- Tests run offline on synthetic feeds built with the helpers in
  `tests/conftest.py`. Do not commit real feeds or generated reports. `data/`,
  `out/` and `*.zip` are ignored by Git.
- Assert exact values that you worked out by hand, not just "it ran".
- For a bug fix, add a test that fails without the fix.
- For ingestion or path handling, add the hostile case as well as the valid one.
- If you use a public feed for a manual check, follow its license. Helsinki
  Region Transport (HSL) data is CC BY 4.0: credit HSL, link the license, and say
  what you changed in anything you share.

## SQL

Bind values with `?`. Only fixed identifiers from our own code, such as the schema
names `a`, `b` and `feed`, may be interpolated into a query. Nothing read from a
feed or a tool argument may be.

## Pull request checklist

- [ ] The change does one thing, and the description says why it is needed.
- [ ] `uv run pytest` passes, and new behaviour has tests.
- [ ] Output is still deterministic, and no number is computed outside the core.
- [ ] Changed output fields are typed in `models.py`, documented, and reflected in
      `schema_version` if the contract changed.
- [ ] MCP tools stay read-only, bounded, and limited to the data directory.
- [ ] No credentials, private data, personal paths, or real feeds are included.
- [ ] New dependencies are justified and have an Apache-2.0-compatible license.
- [ ] User-facing docs are updated.

## License

Contributions are accepted under the [Apache License 2.0](LICENSE), as described
in section 5 of the license. Only submit work you have the right to contribute.
