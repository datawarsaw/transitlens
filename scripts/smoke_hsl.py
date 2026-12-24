"""Real-world public GTFS smoke test using official Helsinki HSL feed (CC BY 4.0).

Source: https://infopalvelut.storage.hsldev.com/gtfs/hsl.zip (Mobility Database mdb-865)
License: Creative Commons Attribution 4.0 (CC BY 4.0) — Helsinki Region Transport (HSL).
"""

from __future__ import annotations

import json
import time
import urllib.request
from pathlib import Path

import truststore

truststore.inject_into_ssl()

from transitlens.diff import compare_feeds, inspect_feed
from transitlens.export import write_diff_bundle
from transitlens.models import DiffConfig

HSL_URL = "https://infopalvelut.storage.hsldev.com/gtfs/hsl.zip"


def main() -> None:
    root = Path(__file__).resolve().parent.parent
    data_dir = root / "data"
    out_dir = root / "out" / "hsl_smoke"
    data_dir.mkdir(parents=True, exist_ok=True)
    hsl_zip = data_dir / "hsl.zip"

    if not hsl_zip.exists():
        print(f"Downloading official HSL GTFS (CC BY 4.0) from {HSL_URL} ...")
        t0 = time.perf_counter()
        urllib.request.urlretrieve(HSL_URL, hsl_zip)
        print(f"Downloaded {hsl_zip.stat().st_size / 1_048_576:.2f} MiB in {time.perf_counter() - t0:.2f}s")

    t1 = time.perf_counter()
    insp = inspect_feed(hsl_zip)
    print(f"\n[inspect_feed] completed in {time.perf_counter() - t1:.2f}s:")
    print(json.dumps(insp.model_dump(mode="json"), indent=2, sort_keys=True))

    # 1. Identical feed on representative weekday -> must be exact zero diff
    t2 = time.perf_counter()
    zero_rep = compare_feeds(hsl_zip, hsl_zip, DiffConfig(day_type="weekday"))
    print(
        f"\n[zero-diff check] completed in {time.perf_counter() - t2:.2f}s | "
        f"date={zero_rep.parameters.resolved_date_a} | "
        f"trips_a={zero_rep.summary.trips_a} | trips_delta={zero_rep.summary.trips_delta} | "
        f"routes_changed={zero_rep.summary.routes_changed} | stops_changed={zero_rep.summary.stops_changed}"
    )

    # 2. Same feed comparing representative weekday vs saturday (explicit per-feed date test on real scale)
    sat_rep = compare_feeds(hsl_zip, hsl_zip, DiffConfig(day_type="saturday"))
    wk_date = zero_rep.parameters.resolved_date_a
    sat_date = sat_rep.parameters.resolved_date_a
    t3 = time.perf_counter()
    cmp = compare_feeds(
        hsl_zip,
        hsl_zip,
        DiffConfig(service_date_a=wk_date, service_date_b=sat_date),
        attribution=(
            "Contains data from Helsinki Region Transport (HSL), licensed under CC BY 4.0 "
            "(https://www.hsl.fi/en/hsl/open-data). Data was compared and aggregated by TransitLens."
        ),
    )
    written = write_diff_bundle(cmp, out_dir)
    print(
        f"\n[weekday ({wk_date}) vs saturday ({sat_date})] completed in {time.perf_counter() - t3:.2f}s:"
    )
    print(json.dumps(cmp.summary.model_dump(mode="json"), indent=2, sort_keys=True))
    print("Bundle written:", {k: str(v) for k, v in written.items()})


if __name__ == "__main__":
    main()
