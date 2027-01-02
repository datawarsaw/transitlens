# TransitLens GTFS Builder: offline browser edition

One HTML file that turns an Excel timetable into a GTFS Schedule ZIP. Open `index.html` in a current browser. There is nothing to install, and it works without a network connection.

It is separate from the local Python app in the parent folder. That app has its own server, checks and version comparison.

## What it does

1. Choose an `.xlsx` file, or start from a synthetic sample.
2. Review the mapping. Sheets, header rows and columns are detected from English, Polish and Finnish names; you can change each choice. The file does not have to follow the Builder template.
3. Fix the cells that the built-in checks list.
4. Optionally open the map editor to move stops, reorder them and add route shapes.
5. Download the GTFS ZIP or an edited Excel copy.

The built-in checks cover the Builder format only. Run a full GTFS validator before you publish a feed.

## Map editor and route shapes

Select **Open map editor** next to the validation results. To try it without a file, select **Try the map editor**, or open any guided sample on the map.

- **Stops:** drag them, move them with the arrow keys, or type coordinates. The Builder's own **Undo** covers map edits too. The map's Undo and Redo start again after an edit in the grid.
- **Shapes are optional.** Select **Include shapes.txt & shape_id in GTFS ZIP** to add them. Without it, the ZIP is the same as before. The setting is off again for each new workbook.
- **Shapes are straight lines between stops** until you load roads from a local GeoJSON file (`LineString` or `MultiLineString`, up to 8 MiB). A segment stays straight if no road is within the snap tolerance or the roads do not connect. The map and its badge show which kind you have.
- **Road routing is simple.** It finds the shortest path and ignores one-way streets, turn restrictions and bus rules. It snaps to road vertices, not to points between them. Check the result before you publish. Large road files can make the page slow.
- **The sample roads and basemap are synthetic** (CC0-1.0). They fit only the Network sample, so the page offers them only for that sample. They do not show real streets.
- There are no map tiles or online routing. For your own GeoJSON, follow the license of its source.

## Privacy

- Files are read, edited and exported in the browser tab. The page has no network calls, storage, cookies or analytics, and loads no other files.
- Edits are lost when the tab closes, unless you download the Excel copy.
- All bundled samples are synthetic. Some use real public place names in Warsaw.
- A hosted copy still involves an ordinary page request, so the web host sees the visitor's IP address and browser details, but not the workbook.
- Host it with this header, so that the browser itself blocks connections from the page:

```text
Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'
```

## Third-party code

The page embeds the XML parser [sax](https://github.com/isaacs/sax-js) 1.6.1, under the Blue Oak Model License 1.0.0. Only comments differ from the npm release, so that the code can sit inside an HTML script element. The license text is in the page footer and in [LICENSE-sax.md](LICENSE-sax.md). The rest is TransitLens code under the repository [license](../../LICENSE).

## Checks

`index.html` is a finished build. Its SHA-256 is pinned in `builder/test_offline_page.py`; update the hash there together with the file.

```powershell
uv run --with playwright==1.64.0 python scripts/qa_offline.py --out-dir out/offline-qa
```

This drives the page in Chrome with the network switched off: it fixes and exports a sample, maps a synthetic Polish workbook that does not follow the template, exports it, and compares the result with the Python engine. It then edits the Network sample on the map, routes it along the synthetic roads and checks the exported shapes. Add `--url` to test a hosted copy and `--validator-jar` to run the MobilityData GTFS Validator. `make_carrier_sample.py` writes the Polish workbook.
