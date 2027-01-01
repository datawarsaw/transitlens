# P16 verification and release gates · 2026-12-31

## Integration

The local qa/p16 branch starts at main 56c429558736d380c20f521aa1e87cfcb88f76f9.
The 21 draft heads form a single ancestry chain (#1–3, #5–22, 42 commits).
#4 has no pull ref and the issue API returned 404. #17 is P15 and #18 is P14.2, in that order.
The initial index matched 744b46254d4176b4a8ee596752d192a1c93928ac exactly.
Apply #23 (211b592) once as the separate README and changelog delta. The three-way application was clean.
The per-base hashes, file changes, counts and check states are in the local out/pr-audit.txt.
All 22 PR summaries showed passing checks. [Main CI](https://github.com/datawarsaw/transitlens/actions/runs/51687001736) passed.
[Preview CI](https://github.com/datawarsaw/transitlens/actions/runs/52627851332) applies to the preview only.
The branch API returned protected=false and no required checks. Treat main as restricted by owner instruction.

After approval, refresh main and compare every head with the audit. Review one integrated diff against main.
Do not also merge the component PRs or reapply #23. Require review of the final SHA, CI on Linux and Windows
with Python 3.10 and 3.12, validator checks, the offline browser job including Firefox, wheel smoke,
and owner acceptance. Only then merge once and mark included PRs superseded after checking tree equality.
No independent review or hosted candidate run was performed here.

## Weekly report and recovery

[Scheduled run](https://github.com/datawarsaw/transitlens/actions/runs/52326738762) succeeded on 28 December.
Pages built 2f67c110c1c4c6a0b2639a5af0d347f626c5a341 at 15:32:45 UTC.
The home subtree did not change. Both report and home URLs returned 200 on both hosts.
A and B are 2027-01-08 (Friday) and 2027-01-02 (Saturday). The run log confirms a single snapshot.
Both Pages prefixes are 24dc997ef4cc. Both WDS prefixes are 73802f9ae5dc.
The historical HTML exposes 12 hex digits per input, insufficient to recover the full new feed digest.
Report HTML SHA-256 on Pages is 59cf9ddc7694a6a3d1e6083d030978aaee538e82ba054fc285a4674660ccb61b.
WDS returned 27b471130a063b64928760815920f9cbd173b6403f44620252ef1688e9eb14e1.
The deployed Builder and local offline file both hash to 6030e72fefc8d397f97f90c894456a3501308617cf8085b889a062b1e6d1f9c9.

WDS automation no longer listens for `page_build`, which GITHUB_TOKEN pushes and builds do not raise.
After successful main CI or the weekly job, `prepare` waits up to 900 s for public Pages to serve the
exact gh-pages bytes (doubling pauses from 5 s to 60 s, 30 s per request, cache-busting query).
Stale or unreachable Pages ends the run and leaves the deployed Worker unchanged.
`publish` runs only when `WDS_ENABLED` is `true`, in the `production` environment. After approval it
rechecks main, its push CI and gh-pages, then deploys, compares all three routes, their security
headers and the http redirect for up to 300 s, and rolls back on any failure or interruption.
A rollback counts only when the deployments API reports the recorded version at 100%.
For manual recovery run the workflow from main with `rollback_version`. The job summary records it.
If a runner is killed, no automatic rollback runs; use the manual one.
The report and landing page now have a CSP. Landing page links stay on GitHub Pages until parity.

Before enabling, the owner must create the `production` environment (only `github-pages` existed on
31 December) with required reviewers and a main-only branch rule, the `WDS_API_TOKEN` secret and the
`WDS_ACCOUNT_ID` variable. Do not edit apex or mail records. The handover lists
b077cd7a-0eb6-4b07-aade-0412fd1738d7 as active on 30 December; never assume it is still current.
Deploy and rollback were tested with fakes only. Real Pages staging and `wrangler dev` were run locally.

## Browser and feed evidence (P16.5)

Root cause of the Firefox failure: the Windows worktree carries a low mandatory integrity label, so a
Python or Firefox started from inside it cannot launch Firefox content processes. The same label made
pytest fall back to `pytest-of-micha` in the repository root. With the virtual environment and browsers
outside the worktree, Firefox passes on Windows. No ACL was changed.

`scripts/qa_regression.py` passed in Chrome/Chromium, Firefox and WebKit on Windows and in an
ephemeral Linux container: desktop, 390 px and phone profiles (Pixel 7 and iPhone 13 emulation;
Firefox has touch and a 390 px viewport only), keyboard only, agency midnight with the opposite
browser timezone, invalid, oversized and Unicode inputs, and 149,564 cells that validate and export.
All three produced one ZIP hash. Linux drop-to-review took 6.0 to 7.0 s with a worst timer gap of
149 ms; the limits are 20 s and 2 s. Offline Chrome QA with the validator passed on Linux.
The offline Builder is unchanged (SHA-256 6030e72fefc8d397f97f90c894456a3501308617cf8085b889a062b1e6d1f9c9).

Lighthouse (Chrome DevTools, local staged assets): Builder mobile 100 accessibility and 100 best
practices; report desktop 100 and 100; landing mobile 96 and 96. The landing page is unchanged from
main and has two low-contrast nodes (Copy button 3.37:1, "Data note:" 4.21:1). Its best-practices
deduction is console noise from the missing favicon and Lighthouse probes blocked by the new CSP.

## Packaging and test counts (P16.5)

The sdist is an allow list. A build after `npm ci` (595 files in node_modules) with planted scratch
matched the clean build byte for byte on Linux:

| File | Members | Bytes | SHA-256 |
| --- | --- | --- | --- |
| transitlens-0.1.1rc1-py3-none-any.whl | 16 | 48651 | a5c7ec415bda440e87e364c36d7cd46acb4add43ff8c1df896c8f66e56121c40 |
| transitlens-0.1.1rc1.tar.gz | 148 | 1746171 | 052fa18b53c6c85967874d067fba04bbb0d6d1b74af0684551e4cb2158dd5ace |

These hashes precede the final edit of this document, which the sdist contains, so rebuild before
publishing. The CLI and all seven MCP tools passed from the installed wheel on Python 3.10 and 3.12.
pytest went from 212 to 225 passing (50 core, 175 Builder) with 193 subtests, on Python 3.10 and 3.12,
on Windows and Linux. Node stayed at 239. actionlint 1.7.7 passed both changed workflows.
Validator, operator and offline jobs ran on Linux only; no Java was available on Windows.

## Operator experiment and protocol

Run python scripts/qa_operator.py PATH_TO_PINNED_JAR with Java 21 in a fresh output directory.
A five-sheet grid and a six-sheet template with explicit Trips both rejected Times!A3 = 999.
One edit restored 002. Both retained 001 and 002, 23:55:00 and 24:10:00.
Automated parse through correction and first ZIP took 24.47 and 18.64 ms respectively.
These single observations exclude human entry and external validation. Both ZIPs matched byte for byte.
Self diff gave zero, the extra trip gave +1 trip and +2 departures. MobilityData 9.0.1
reported zero errors and 4/5 warnings on the two unique feeds. Review recommended fields, files and coverage.
[National RTAP](https://www.nationalrtap.org/Technology-Tools/GTFS-Builder) uses two Excel workbooks
and 12 data tabs in ImportExport. [excel2gtfs](https://github.com/jeffkess/excel2gtfs)
uses schedule tabs keyed by service ID with stop-time columns. This is a documentation comparison only.

Proceed to a local prototype trial. Defer adoption. With operator consent, alternate which format comes first,
provide only synthetic inputs and ask the participant to find 999, correct it, export twice and add a trip.
Record elapsed time to first validator-clean ZIP, prompts, edits, source-cell accuracy and preferred format.
Stop for lost IDs, shifted times, untraceable errors, nondeterminism, unexpected deltas or validator errors.
Do not collect private workbooks. No participant was contacted.

## Codex for OSS evidence draft

[TransitLens](https://github.com/datawarsaw/transitlens) is Apache-2.0 software maintained by Michal Domaradzki.
The [published 0.1.0 package](https://pypi.org/project/transitlens/0.1.0/) compares scheduled GTFS feeds
and exposes a CLI and seven read-only GeoQuery tools. The [Builder](https://transitlens.wds.quest/builder/)
is a separate public preview. The local 0.1.1rc1 version is proposed for review only.
Codex would support regression coverage across browser engines, reproducible feed comparisons and
review of user-reported import failures using minimized synthetic fixtures.
Use the CI, license, validator outputs and changelog as evidence. No operator adoption or measured savings
are claimed. Recheck application details and eligibility with the maintainer before any submission.
No terms accepted, application submitted, tag created or release published.
