"""Command-line interface for TransitLens."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from transitlens.diff import compare_feeds, inspect_feed
from transitlens.export import report_to_json, write_diff_bundle
from transitlens.ingest import GTFSSchemaError, ZipSafetyError
from transitlens.models import DiffConfig
from transitlens.shapes import build_routes_diff_geojson


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="transitlens",
        description="Deterministic GTFS Schedule inspection and version-diff CLI.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_inspect = sub.add_parser("inspect", help="Inspect a single GTFS Schedule ZIP.")
    p_inspect.add_argument("feed_zip", type=Path, help="Path to GTFS .zip file.")

    p_diff = sub.add_parser("diff", help="Compare two GTFS Schedule ZIP versions.")
    p_diff.add_argument("feed_a", type=Path, help="Baseline GTFS .zip file (Feed A).")
    p_diff.add_argument("feed_b", type=Path, help="Comparison GTFS .zip file (Feed B).")
    p_diff.add_argument("--date", dest="service_date", help="Explicit comparison date (YYYY-MM-DD).")
    p_diff.add_argument("--date-a", dest="service_date_a", help="Explicit date for Feed A (YYYY-MM-DD).")
    p_diff.add_argument("--date-b", dest="service_date_b", help="Explicit date for Feed B (YYYY-MM-DD).")
    p_diff.add_argument(
        "--day-type",
        choices=["weekday", "saturday", "sunday"],
        help="Representative day type when --date is omitted (default: weekday).",
    )
    p_diff.add_argument("--window-start", help="Optional GTFS start time (HH:MM:SS, supports >=24:00:00).")
    p_diff.add_argument("--window-end", help="Optional GTFS end time (HH:MM:SS, supports >=24:00:00).")
    p_diff.add_argument("--out-dir", type=Path, help="Directory to write JSON/CSV/GeoJSON/HTML bundle.")
    p_diff.add_argument(
        "--include-unchanged-geojson",
        action="store_true",
        help="Include unchanged stops in stops_diff.geojson.",
    )
    p_diff.add_argument(
        "--include-route-shapes",
        action="store_true",
        help="Also export routes_diff.geojson from GTFS shapes.txt when writing --out-dir.",
    )
    p_diff.add_argument(
        "--validator-report-a",
        type=Path,
        help="Optional MobilityData gtfs-validator report.json for Feed A.",
    )
    p_diff.add_argument(
        "--validator-report-b",
        type=Path,
        help="Optional MobilityData gtfs-validator report.json for Feed B.",
    )
    p_diff.add_argument(
        "--attribution",
        help="Optional data-source license/attribution credit shown in HTML and GeoJSON metadata.",
    )
    p_diff.add_argument(
        "--raw-csv",
        action="store_true",
        help="Write CSV text cells verbatim, without the formula-injection quote prefix.",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    try:
        if args.command == "inspect":
            result = inspect_feed(args.feed_zip)
            print(json.dumps(result.model_dump(mode="json"), indent=2, sort_keys=True))
            return 0

        if args.command == "diff":
            cfg = DiffConfig(
                service_date=args.service_date,
                service_date_a=args.service_date_a,
                service_date_b=args.service_date_b,
                day_type=args.day_type or ("weekday" if not (args.service_date or args.service_date_a) else None),
                time_window_start=args.window_start,
                time_window_end=args.window_end,
            )
            report = compare_feeds(
                args.feed_a,
                args.feed_b,
                config=cfg,
                validator_report_a=args.validator_report_a,
                validator_report_b=args.validator_report_b,
                attribution=args.attribution,
            )
            if args.out_dir:
                routes_geojson = (
                    build_routes_diff_geojson(args.feed_a, args.feed_b, report)
                    if args.include_route_shapes
                    else None
                )
                written = write_diff_bundle(
                    report,
                    args.out_dir,
                    include_unchanged_geojson=args.include_unchanged_geojson,
                    routes_geojson=routes_geojson,
                    sanitize_csv=not args.raw_csv,
                )
                print(
                    json.dumps(
                        {
                            "summary": report.summary.model_dump(mode="json"),
                            "files": {k: str(v) for k, v in written.items()},
                        },
                        indent=2,
                        sort_keys=True,
                    )
                )
            else:
                sys.stdout.write(report_to_json(report))
            return 0
    except (ZipSafetyError, GTFSSchemaError, ValueError, FileNotFoundError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
