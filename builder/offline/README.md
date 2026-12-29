# TransitLens GTFS Builder: offline browser edition

One HTML file that turns an Excel or PDF timetable into a GTFS Schedule ZIP. Open `index.html` in a current browser. There is nothing to install, and it works without a network connection.

It is separate from the local Python app in the parent folder. That app has its own server, checks and version comparison.

## What it does

1. Choose an `.xlsx` file, a text-based PDF timetable, or a synthetic sample. For a PDF, see [PDF timetables](#pdf-timetables).
2. Review the mapping. Sheets, header rows and columns are detected from English, Polish and Finnish names; you can change each choice. The file does not have to follow the Builder template.
3. Fix the cells that the built-in checks list.
4. Optionally fill in stop IDs and positions from a GTFS feed that you already have. See [Stop matching](#stop-matching).
5. Optionally open the map editor to move stops, reorder them and add route shapes.
6. Download the GTFS ZIP or an edited Excel copy, or [update a GTFS feed](#update-an-existing-feed) that you already have.

You can also [edit a route](#edit-a-route) or [edit the times](#timetable-studio) of a GTFS feed directly, without a timetable file.

The built-in checks cover the Builder format only. Run a full GTFS validator before you publish a feed.

## PDF timetables

Select **Choose PDF timetable**. The PDF must contain real text, with stops in rows and one column for each trip. This is common for Finnish regional and long-distance buses.

1. **Choose tables.** Each table shows its stops and times. You can choose several, for example both directions. Tables with the same stops in the same order are joined as more trips; other tables are added as more rows.
2. **Check times.** Times are placed by their position on the page, so an empty cell stays in its own column. You decide what to do with every empty cell, sign, unclear position, unreadable value and trip past midnight. You cannot continue while a question is open.
3. **Add details.** A PDF does not contain agency data, stop IDs or coordinates. Type them, download the details file, fill it in with Excel and load it again, or [match the stops](#stop-matching) to a GTFS feed. Days, dates and line numbers found in the PDF are filled in, but you must confirm them.
4. **Open in the editor.** From here it works like an Excel import: checks, corrections, map, Excel copy and GTFS ZIP. Export stays blocked while something is missing or wrong.

What to know:

- **Refused:** scans, pages that list minutes under each hour, times without a colon or dot, password-protected files, and tables where too many cells are unclear. There is no OCR.
- **Headings drawn as pictures cannot be read.** If the day name is missing, choose the days yourself.
- **Mistakes in the PDF stay visible.** If time goes backwards, nothing is changed and export is blocked until you correct it.
- **Notes are not exported.** Signs such as `T` (on request) are listed for you to read, because the Builder has no field for them.
- **Public holidays and school days are not known.** Add or remove single dates.
- **Buses only.** Train timetables may be readable, but the Builder cannot export them as trains.
- **Limits:** 20 MiB, 200 pages, 20 seconds for each step, 128 trips.

## Stop matching

Select **Match stops to a GTFS feed**, either in the PDF details or next to the validation results of an open workbook. Then choose a GTFS ZIP. The feed is read on your device.

**What is filled in automatically.** A stop is selected for you only if all of this is true:

- Its full name is equal, including the platform. Upper and lower case and signs such as `*` do not matter; `ä` and `a` are different.
- It is the only such stop on the timetable's own line, in the timetable's own stop order. This also separates the two sides of a road.
- At least half of the times agree with the feed, and no other platform of the same place fits better.
- The timetable has no ID or position of its own. IDs such as `TMP01`, which the page created, count as empty.

**What you decide.** Everything else is listed with its evidence and the possible stops. You can also search the whole feed or leave a stop empty. In particular:

- **A stop with the same name that the line does not use is a conflict**, not a match. The printed platform may be out of date.
- If one printed name stands for different platforms, for example one in each direction, you can choose for each row.
- Existing IDs and positions stay as they are unless you choose otherwise.

GTFS export stays blocked while a stop has no ID or position. **Undo** restores the state before matching. Times, stop order and other sheets do not change. Stop names change only if you select that option.

What to know:

- **Choose the line** if the page cannot find it. Without a line, or with a single `stops.txt`, nothing is selected automatically.
- **Agreement is not proof.** The feed may be older or newer than the timetable, and times are compared without regard to the day. Check the result on the map.
- **Refused:** damaged, password-protected or ZIP64 files, several feeds in one ZIP, and text that is not UTF-8. Rows with a wrong number of columns and repeated stop IDs are ignored and reported.
- **Limits:** 300 MiB for the ZIP, 300,000 stops, 3 GB for `stop_times.txt`, 120 seconds for each step. Only stops, routes, trips and stop times are read.

## Update an existing feed

Open and check the new timetable from Excel or PDF first. Its stop IDs must be those of the feed; [match the stops](#stop-matching) if they are not. Stops that are really new can be [added](#new-stops). Then select **Update an existing GTFS feed** next to the validation results and choose the GTFS ZIP.

**What is compared.** The page compares departures of the same line with the same stops in the same order, date by date. It uses the weekdays, added dates and removed dates of both sides.

| Result | Meaning |
|---|---|
| Changed times | One feed trip clearly corresponds, up to 20 minutes earlier or later |
| New departures | The timetable has it, the feed does not |
| Only in the feed | The feed has it, the timetable does not |
| Unchanged | Same times. A timetable in minutes agrees with any second of that minute |
| Needs a decision | It is not clear which trip corresponds, or the change is not supported |
| Not compared | Trips of the line with other stops, for example the other direction. They stay as they are |

**Dates.** By default only the dates on which the timetable itself runs are changed. You can add the dates on which the feed has exactly the same trips of the line. Dates outside the period of the feed cannot be updated.

**Before and after.** The timetable view has one column for each departure and shows both times where they differ. The map shows new and dropped segments, new stops, and stops with new times. Dotted lines are straight connectors, not roads. A new stop that is reached by one has a dotted ring and a caption at every zoom level, because the line can be shorter than the marker; the same facts are listed as text below it. Switch between all proposed changes and only what is approved, which is what will be saved. **Look at one date** limits both views. The map has no background, because the page has no network access.

**Approval.** Nothing is approved in advance. **Approve all** covers changed and new departures, never removals. Removing departures needs an approval for each one and a final confirmation. If the timetable, the dates, the line or a decision changes, approvals of everything that looks different are dropped.

**What is written.** You get a new ZIP; the original is not changed.

- Files without changes are copied byte for byte, including files that are not part of GTFS. In changed files, all other rows keep their exact text.
- Services are shared between lines, so existing calendar rows never change. If a trip changes on all of its dates, it is edited in place. If it changes on some dates, only this trip gets its own service, such as `ARKI_u1`. New IDs end in `_u1`, `_u2` and so on.
- A new departure copies an existing trip with the same stops: route shape, headsign and other columns, but not the vehicle block.
- Stops that the timetable does not list move with their neighbours. These times are estimates: the page and the report mark each of them, and `timepoint` is set to `0` if the feed has that column.
- Before saving, the page reads the new ZIP again and checks every service day of the line. If anything differs from the approved changes, nothing is saved.

### New stops

A stop whose ID is not in the feed is listed under **New stops**. Nothing uses it until you confirm it, and it is written only together with an approved departure that serves it.

- **Refused:** temporary IDs such as `TMP01`, IDs that differ from an existing one only in zeros at the start or in capital letters, missing positions, times that would run backwards, and positions that need more than 150 km/h. A stop within 100 m of an existing one gets a warning.
- **Arrival and departure** are the time in the timetable. Within the same minute, seconds may move so that time does not run backwards.
- **Place on the line.** The new stop goes between its neighbours in the timetable. If the feed has more stops there, the shortest way decides. If two places are almost equally short, you must choose.
- **Route shape.** Up to 50 m from the route, the shape stays. Otherwise the trip gets a copy, such as `R5_u1`, with a straight line to the stop and back. **It does not follow roads**, so correct it before you publish. Old shapes always stay, even if no trip uses them any more.
- **Other columns** of `stops.txt`, such as `zone_id`, are empty for a new stop. The page and the report list them.
- Only the compared trips get the stop. Add the other direction with its own timetable.

### Not supported, and never applied

- Existing stops of the feed that the line does not serve yet, removed stops, and new stop orders. Use the [route editor](#edit-a-route) for these.
- New stops in a trip that `translations.txt` refers to, or whose shape cannot be read.
- Trips that repeat by `frequencies.txt`.
- Removing a trip that another file refers to, such as `transfers.txt`, or changing it on only some of its dates.
- A departure after midnight that the feed writes in another way, such as `24:10` in the feed and `00:10` in the timetable. Neither side is changed until the timetable uses the same way.
- Feeds with repeated IDs, invalid times or rows with a wrong number of columns.

`feed_info.txt` is not changed, so update its version and dates yourself. Run a full GTFS validator before you publish the feed. **Save change report** gives a JSON file. For approved changes, trips, services, shapes, dates and stop times are read from the finished ZIP. It also lists what was not approved, new stops, estimates, and the SHA-256 of both feeds.

## Edit a route

Select **Edit a route in a GTFS feed**, choose the GTFS ZIP, the line and a trip pattern. A pattern is all trips with the same stops, route shape and direction. Everything happens on your device, and you get a new ZIP.

**Stops.** Add a stop that the feed already has, by name, ID or on the map. Take a stop out, or move it earlier or later. **Undo**, **Redo** and **Put back** restore earlier states. A stop that you take out stays in `stops.txt` and on all other patterns. New stops still come from a [timetable](#new-stops).

**The way between two stops** is one of these. Select the line between two stops in the list to change it.

| Way | Meaning |
|---|---|
| Route shape of the feed | The part of the old shape. Used where the stops lie within 50 m of it |
| Along roads | The shortest way in your road file. Add points that the bus must pass to describe a detour |
| Straight line, not a road | Only if you accept it. Dotted and captioned on the map, named in the report |
| Way not known | No road file, no road within 50 m, or roads that do not connect. Nothing is drawn, and no departure can be approved |

**Road file.** Load a GeoJSON file with lines in longitude and latitude, up to 60 MiB, for example an extract of OpenStreetMap. Roads connect only where lines share a point. The tags `oneway`, `junction=roundabout`, `access`, `bus` and `psv` are used if present, and footpaths and cycle paths are left out. Turn restrictions, heights and weights are not known. If the bus would have to turn round, the page says so. Only bus lines can follow roads.

**Times** are calculated from the length of the way. Unchanged parts keep their travel time; a longer way adds time at the average speed of the trip, or at a speed that you set. Extra time for stopping is not included. You choose what happens to later stops:

- **Later stops move, timing points keep their times** (default if the feed marks exact times with `timepoint=1`). If the bus would have to drive much faster to keep one, the change is refused.
- **All later stops move**, or **all other stops keep their times**.

Every calculated time is marked as an estimate, also with `timepoint=0` if the feed has that column. Correct a time for one departure, or the travel time between two stops for all departures. Times after midnight stay on their service day, such as `24:10`.

**Dates and approval** work as in an update: all dates of a departure or only some, nothing approved in advance, and an approval is dropped if anything about the change becomes different. Trips that change on some dates get their own service. Old shapes, calendar rows, IDs and all other trips stay as they are. The new ZIP is read again and checked before it is saved, and **Save change report** describes it.

**Refused:** trips in `frequencies.txt`; new stop orders for trips that `translations.txt` refers to; taking out or moving stops of trips that another file refers to, or changing them on only some dates; the same stop twice in a row; more than 100 km/h; times that run backwards or start before the service day; and shapes that cannot be read. If the feed has no shape for the trips, none is written.

Save one pattern at a time. **Edit the saved feed further** continues with the result, for example with the other direction.

## Timetable Studio

Select **Open Timetable Studio**, choose the GTFS ZIP, the line and a direction. The page shows all departures of one date in a table, with stops in rows, and in a time–distance diagram, with time from left to right and the stops from top to bottom. Both always show the same times. Everything happens on your device, and you get a new ZIP.

**Change times.** Choose first what a changed time moves: only this stop, also all later stops, or the whole departure.

- **In the table:** arrow keys move, Enter or a digit types a time, `+` and `−` move it by one minute, Space selects a departure.
- **In the diagram:** drag a point, or select it and use the arrow keys. The dashed line and the shaded area show the times of the feed. Escape cancels a drag.
- **Below the table:** arrival and departure of the selected cell as text fields.
- **Undo** and **Redo** (Ctrl+Z, Ctrl+Y) cover both views and all steps below.

**Several departures.** Select them in the first row of the table or by time.

- **Move or copy** them by a number of minutes.
- **Add departures** every 15, 30, 60 or any other number of minutes. They copy the times that are shown for one departure, also its stops, route shape, headsign and trip number, but not its vehicle block. If a departure with the same stops already starts in that minute, it is left out. A journey time replaces that of the copied departure; only typed or dragged times are taken over as they are.
- **Journey time by time of day:** for example 120% for departures from 07:00 to 09:00 and 100% for all others. You set the periods and the percent; nothing is assumed about peak hours.
- **Dwell:** the time at one stop, or at all stops between the first and the last.

Journey time and dwell always start from the times of the feed, so using them twice does not add up. They leave departures with typed or dragged times alone, unless you select that these may be replaced.

**What stays as it is.** Stops and their order, skipped stops, stops without a time, seconds, `timepoint`, services, shapes and all other lines. Times after midnight stay on their service day, such as `24:10`; if you type `00:10` there, the page asks for `24:10`.

**Dates.** Changes apply on all dates of each departure, only on the date that is shown, for example a holiday, or on some dates. Trips that change on some dates get their own service, as in an [update](#update-an-existing-feed).

**Intervals and conflicts** are checked for every service day of the direction, together with trips of the day before that run after midnight:

| Shown | Meaning |
|---|---|
| Irregular interval | It differs from both intervals beside it, or from your planned interval, by more than the allowed difference |
| Too close | Less than the smallest interval that you set, at the measured stop |
| Overtaking | One departure passes another one between two stops |
| Same departure twice | Same stops and times |
| Same vehicle | Two trips of one vehicle block overlap, also with other lines. The block is removed from the changed trip |

Conflicts that the feed already has are listed apart. If the approved departures cause new ones, you must confirm that you have checked them before you can save. Times that run backwards, more than 100 km/h for buses, a second copy of the same departure, and trips in `frequencies.txt` cannot be approved at all.

**Approval, writing and the check of the new ZIP** work as in an update. **Save change report** says for each time whether it was typed or dragged, moved, calculated or copied, and lists the remaining conflicts.

Save one direction at a time. **Edit the saved feed further** continues with the result, for example with the other direction.

Not included: taking departures out that the feed already has (use an [update](#update-an-existing-feed)), new or removed stops (use the [route editor](#edit-a-route)), driver planning and block optimization. The table shows up to 150 departures at once; choose a shorter period for more.

## Vehicle Blocks and Fleet Timeline

Select **Open Vehicle Blocks**, or switch to the **Vehicle Blocks & Timeline** tab inside Timetable Studio. Both views share the same loaded feed, edit state, Undo/Redo history (Ctrl+Z, Ctrl+Y) and date scope.

- **Preserves `block_id`.** Unmodified trips keep their exact GTFS `block_id`. Unrelated lines, trips and calendars stay untouched.
- **Deterministic feasible blocks.** Generates blocks for unassigned trips or rebuilds the selected line across all selected dates, respecting service exceptions, overnight continuations past `24:00`, minimum layovers and configured deadhead times. Cross-line trips that share a block are included as read-only bars when the feed fits within the mate limit.
- **Unknown transfers.** Same-stop transitions have zero deadhead. Different-stop transitions are flagged as unknown until you configure deadhead time (explicit `0` is distinct from unknown) and are never silently assumed to be zero.
- **Interactive Fleet Timeline (Gantt).** Shows route, direction, layovers, deadheads, overnight continuations from the day before and conflicts per vehicle. Drag a trip bar across vehicles (Escape cancels) or use keyboard navigation (`Arrow` keys, `Shift+ArrowUp`/`ArrowDown` to reassign) and the **Assign to vehicle** dropdown below the chart.
- **Safe export.** Overlaps, insufficient layover/deadhead, unknown transfers introduced by an edit, frequency trips and partial-date splits of referenced trips cannot be exported. Date-specific block changes create a separate service so other dates never change.

## Map editor and route shapes

Select **Open map editor** next to the validation results. To try it without a file, select **Try the map editor**, or open any guided sample on the map.

- **Stops:** drag them, move them with the arrow keys, or type coordinates. The Builder's own **Undo** covers map edits too. The map's Undo and Redo start again after an edit in the grid.
- **Shapes are optional.** Select **Include shapes.txt & shape_id in GTFS ZIP** to add them. Without it, the ZIP is the same as before. The setting is off again for each new workbook.
- **Shapes are straight lines between stops** until you load roads from a local GeoJSON file (`LineString` or `MultiLineString`, up to 8 MiB). A segment stays straight if no road is within the snap tolerance or the roads do not connect. The map and its badge show which kind you have.
- **Road routing is simple.** It finds the shortest path and ignores one-way streets, turn restrictions and bus rules. It snaps to road vertices, not to points between them. Check the result before you publish. Large road files can make the page slow.
- **The sample roads and basemap are synthetic** (CC0-1.0). They fit only the Network sample, so the page offers them only for that sample. They do not show real streets.
- There are no map tiles or online routing. For your own GeoJSON, follow the license of its source.

## Privacy

- Files are read, edited and exported in the browser tab. The page has no network calls, storage, cookies or analytics, and loads no other files. The bundled PDF reader contains loading code that is never used; the page policy blocks all connections, also from its worker.
- Edits are lost when the tab closes, unless you download the Excel copy.
- All bundled samples are synthetic. Some use real public place names in Warsaw.
- A hosted copy still involves an ordinary page request, so the web host sees the visitor's IP address and browser details, but not the workbook.
- Host it with this header, so that the browser itself blocks connections from the page:

```text
Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; worker-src blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'
```

## Third-party code

The page embeds [PDF.js](https://github.com/mozilla/pdf.js) 6.5.438 (Apache License 2.0), which includes core-js (MIT). It runs in a worker that has no network access and is stopped if a step takes too long. Only text and its position are read; scripts, forms and links in the PDF are not used. See [LICENSE-pdfjs.txt](LICENSE-pdfjs.txt).

It also embeds the XML parser [sax](https://github.com/isaacs/sax-js) 1.6.1, under the Blue Oak Model License 1.0.0. Only comments differ from the npm release, so that the code can sit inside an HTML script element. The license text is in the page footer and in [LICENSE-sax.md](LICENSE-sax.md). The rest is TransitLens code under the repository [license](../../LICENSE).

## Checks

The PDF import, the stop matching, the feed update, the route editor and the Timetable Studio are built from [pdf/](pdf), [match/](match), [update/](update), [route/](route) and [times/](times): run `npm ci --ignore-scripts`, `npm test` and `npm run build` there. The rest of `index.html` is a finished build. Its SHA-256 is pinned in `builder/test_offline_page.py`; update the hash there together with the file.

```powershell
uv run --with playwright==1.64.0 python scripts/qa_offline.py --out-dir out/offline-qa
```

This drives the page in Chrome with the network switched off: it fixes and exports a sample, maps a synthetic Polish workbook that does not follow the template, exports it, and compares the result with the Python engine. It does the same with a synthetic Finnish PDF from `make_pdf_samples.py` and matches stops to a synthetic feed from `make_gtfs_sample.py`. It updates a second synthetic feed and compares the result with the original in separate Python code. In a third feed it adds a new stop, and compares the ZIP with the change report. In a fourth feed it changes a route along synthetic roads. In a fifth feed it types, drags and generates times in the Timetable Studio and compares the table, the diagram, the report and the ZIP. It also edits the Network sample on the map, routes it along the synthetic roads and checks the exported shapes. Add `--url` to test a hosted copy and `--validator-jar` to run the MobilityData GTFS Validator. `make_carrier_sample.py` writes the Polish workbook.

### Fleet Optimizer

In Vehicle Blocks choose a line and date, then select **Only on** for that date.
Set minimum layover and any known deadheads before choosing **Compare fleet plans**.
The comparison covers one line and one service day (including trips ending after midnight).
It excludes depot trips, other lines and driver duties. Unspecified transfers between different
stops are unavailable. A missing baseline metric means the current plan is incomplete or infeasible.

The optimizer uses minimum-cost matching on time-ordered trips to minimize vehicle count,
then empty driving seconds, then idle time. Utilization is total passenger trip duration
divided by the sum of spans between each vehicle's first departure and last arrival.
The preview supports up to 400 departures. Frequency trips and references that prevent
splitting a trip across dates disable the preview. Use manual assignments in these cases.

Review the trip order before **Apply fleet plan**. Applying replaces line assignments
with fresh OPT IDs and can detach shared vehicles from other routes. Check cross-line
work separately. Use Undo to revert or approve the complete proposal before exporting.

## Scenario Planning (A/B)

Select **Open Scenario Planning**, or switch to the **Scenarios (A/B)** tab inside
Timetable Studio / Vehicle Blocks. Everything runs locally in the browser with no
network calls or browser storage.

- **Immutable Baseline.** Opening Scenarios freezes a read-only **Baseline** snapshot
  from the loaded GTFS feed. Attempting to edit Timetable or Vehicle Blocks while the
  Baseline is active is blocked with a prompt to clone a variant first.
- **Independent A/B Variants.** Clone Baseline (or any variant) into named, independent
  variants. Each scenario keeps its own edit snapshot and its own Undo/Redo stack, so
  switching scenarios safely preserves Undo boundaries.
- **Side-by-Side & Map Comparison.** Compare any two scenarios for the selected line
  and service date (including overnight trips past `24:00` and calendar exceptions):
  scheduled trips, directional headways, vehicles, service distance, deadhead distance,
  vehicle hours, operating cost, and an offline SVG schematic showing stops with shifted times.
- **Configurable Operating Cost.** Configure currency (`EUR`, `PLN`, `USD`, `GBP`,
  `SEK`, `NOK`, `CHF`), cost per service km, cost per deadhead km, cost per vehicle
  hour, fixed cost per vehicle day, and deadhead speed. The formula is shown in the UI,
  XLSX export, and printable PDF report.
- **Honesty & Safety.** Incomplete distances, unknown transfers, infeasible vehicle plans
  and stale assignments are never presented as exact totals or exact deltas. Missing or
  invalid components produce `—` (`N/A` in XLSX) with the reason shown. Straight-line
  stop-to-stop distances and deadhead-time × speed conversions are explicitly labeled `estimate`.
- **Versioned Save / Reopen.** Save and reopen local `.json` project files (`transitlens-builder-project`
  v1) with strict schema, version, cost-rate, baseline-presence and prototype-pollution validation.
  Feed fingerprint mismatches display a warning.
- **Exports.** Export a formula-safe multi-sheet `.xlsx` workbook (`Summary`, `Directions`,
  `Assumptions`, `Scenarios`) that neutralizes leading `=`, `+`, `-`, `@`, `\t`, `\r` text
  cells, and open an in-page **Print / Save PDF report** view (or download standalone HTML).

### Limitations

- Comparison covers one selected line and service date at a time (including overnight trips
  starting on that date); depot pull-in/out trips, driver duties and cross-line cost allocation
  are excluded.
- **Distance hierarchy (P14.1):** (1) `shape_dist_traveled` (only when an explicit unit — `km`,
  `m`, or `mi` — is selected and values are complete and non-decreasing); (2) matched `shapes.txt`
  polyline geometry (`shape_geometry`); (3) straight-line stop-to-stop Haversine fallback labeled
  `estimate` (never exact road km). Distance coverage counts are shown in UI, XLSX, and PDF.
- **Directed deadhead matrix (P14.1):** Import a local `.csv` or `.json` file with columns
  `from_stop_id,to_stop_id,distance_km,duration_sec` (or `duration_min`), plus optional
  `source,notes` (see `builder/offline/scenarios/deadhead-matrix-sample.csv`). Directions
  `A → B` and `B → A` are distinct; conflicting duplicates are rejected; matrix durations
  exceeding the available gap between trips mark the plan `infeasible` (never a fake saving).
  No online routing calls are made automatically.
- **Automatic road routing (P14.2, opt-in):** When missing directed deadhead pairs exist
  across compared plans, Scenario Planning previews the exact unique pair count and lets
  you explicitly click **Route N missing pair(s) (OSRM)**. Offline by default. Sends only
  public stop coordinates `(lon, lat)` to the single allowlisted origin
  `https://router.project-osrm.org` (driving profile, max 1 req/sec, cap 20 pairs/click,
  session-cached, cancellable, stale-state safe). Manual overrides are never overwritten.
  The provider may log requested coordinates and IP. Results carry status `matrix` (not GPS
  actual). Map data © OpenStreetMap contributors · OSRM · Fix the map.
- **Paid vehicle time (no double counting):** Each feasible vehicle block pays for
  `paidVehicleHours = blockSpan = revenueHours + deadheadHours + layoverHours`.
- Original GTFS files and other dates are preserved; exporting GTFS still uses the existing
  approval and verification flow in Timetable Studio / Vehicle Blocks.

