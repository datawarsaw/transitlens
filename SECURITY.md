# Security policy

## Supported versions

TransitLens is pre-release software. Fixes go to the latest version only.

| Version | Supported |
|---|---|
| Latest `0.1.x` release, including pre-releases | Yes |
| Anything older | No |

## Reporting a vulnerability

Please do not open a public issue. Use **Security → Report a vulnerability** on
the project's GitHub repository to send a private report.

Include the affected version or commit, your operating system, the steps to
reproduce, and the impact. A script that builds a small synthetic feed is better
than an attached archive. Leave out credentials and private data.

We aim to acknowledge a report within 7 days and to agree on a disclosure date
with you. These are goals for a volunteer project, not guarantees. We credit
reporters who want it.

## Security model

TransitLens runs locally with your user's permissions. It is a library and a
command-line tool, not a sandbox.

| Input | Trust |
|---|---|
| GTFS archives and everything in them | Untrusted |
| MCP tool arguments, which a model may have been tricked into sending | Untrusted |
| `TRANSITLENS_DATA_DIR`, CLI arguments, the output directory | Trusted, set by you |

### ZIP handling

Before a member is extracted, the loader:

- rejects null bytes, absolute paths, drive prefixes and `..` in member names
- limits an archive to 200 entries and 1.5 GB uncompressed by default
- rejects members over 1 MB that are compressed more than 150 times

Only `.txt` members are extracted. They go to a private temporary directory under
their base name, never the path stored in the archive, and are deleted afterwards.

These checks reduce risk but do not bound total memory, CPU time or temporary disk
use. Two feeds may need about 3 GB of temporary disk.

### MCP server

- It has no tool that writes files, runs caller-supplied SQL or fetches URLs. It
  does write short-lived temporary files while loading a feed.
- Feed names are resolved inside `TRANSITLENS_DATA_DIR`, and paths that end up
  outside it, including through symbolic links, are refused.
- Lists are capped at 200 items, and route shapes at 50 routes. The caps count
  items, not bytes.
- The default transport is stdio. There is no authentication, so do not expose the
  server to a network.

### Running it safely

- Always set `TRANSITLENS_DATA_DIR` to a directory that holds only feeds. If it is
  unset, the server uses its current working directory.
- Use operating system limits, such as a container with memory and CPU caps, for
  feeds you do not trust.
- Treat stop names, route names and feed metadata as data. They reach the model as
  written and could contain instructions aimed at it.
- Be careful when you open CSV exports of untrusted feeds in a spreadsheet. Cells
  that start with `=`, `+`, `-` or `@` may run as formulas.

Known gaps, with their severity and suggested fixes, are listed in the
[QA audit](docs/qa-audit.md).

## Out of scope

- Wrong or outdated data published by a transit agency
- Actions by someone who already controls your user account or data directory
- Vulnerabilities in dependencies with no effect on TransitLens; report those
  upstream
