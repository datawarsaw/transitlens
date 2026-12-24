"""Comprehensive offline unit & integration tests for TransitLens core and CLI."""

from __future__ import annotations

import json
import zipfile
from pathlib import Path

import pytest

from tests.conftest import base_synthetic_feed, write_gtfs_zip
from transitlens.cli import main as cli_main
from transitlens.diff import compare_feeds, inspect_feed
from transitlens.export import report_to_json, report_to_stops_geojson, write_diff_bundle
from transitlens.ingest import GTFSSchemaError, ZipLimits, ZipSafetyError
from transitlens.models import DiffConfig
from transitlens.service import parse_gtfs_time_to_seconds
from transitlens.shapes import build_routes_diff_geojson


def test_overnight_time_parsing() -> None:
    assert parse_gtfs_time_to_seconds("00:05:00") == 300
    assert parse_gtfs_time_to_seconds("24:15:00") == 24 * 3600 + 15 * 60
    assert parse_gtfs_time_to_seconds("25:30:45") == 25 * 3600 + 30 * 60 + 45
    assert parse_gtfs_time_to_seconds("12:60:00") is None
    assert parse_gtfs_time_to_seconds("bad") is None


def test_identical_feed_produces_exact_zero_diff(tmp_path: Path) -> None:
    feed = write_gtfs_zip(tmp_path / "v1.zip", base_synthetic_feed())
    report = compare_feeds(feed, feed, DiffConfig(service_date="2026-04-15"))

    s = report.summary
    assert s.routes_added == 0
    assert s.routes_removed == 0
    assert s.routes_changed == 0
    assert s.routes_unchanged == 2
    assert s.stops_added == 0
    assert s.stops_removed == 0
    assert s.stops_changed == 0
    assert s.stops_unchanged == 3
    assert s.trips_a == 4
    assert s.trips_b == 4
    assert s.trips_delta == 0
    assert s.departures_delta == 0
    assert s.overnight_trips_a == 1
    assert s.overnight_trips_b == 1
    assert report.feed_a.sha256 == report.feed_b.sha256


def test_calendar_exceptions_and_overnight_window(tmp_path: Path) -> None:
    feed = write_gtfs_zip(tmp_path / "v1.zip", base_synthetic_feed())

    # 2026-05-01 is a Friday, but calendar_dates removes WK (exc=2) and adds SAT (exc=1) -> only T_SAT runs!
    holiday = compare_feeds(feed, feed, DiffConfig(service_date="2026-05-01"))
    assert holiday.summary.trips_a == 1
    assert holiday.summary.departures_a == 2
    assert holiday.summary.overnight_trips_a == 0

    # Overnight time window 24:00:00..26:00:00 on a regular Wednesday captures only T_NIGHT
    overnight = compare_feeds(
        feed,
        feed,
        DiffConfig(
            service_date="2026-04-15",
            time_window_start="24:00:00",
            time_window_end="26:00:00",
        ),
    )
    assert overnight.summary.trips_a == 1
    assert overnight.summary.departures_a == 2
    assert overnight.summary.overnight_trips_a == 1


def test_synthetic_changes_exact_metrics_and_stop_id_churn_ambiguity(tmp_path: Path) -> None:
    f_a = base_synthetic_feed()
    f_b = base_synthetic_feed()

    # Modify Feed B:
    # 1. Remove route R2, add route R3, add an extra trip on R1 (08:15 -> headway changes from 30/945 mix)
    # 2. Move S2 slightly (~22m north), replace S3 with S3_NEW (~11m away -> suspected stop-ID churn!)
    f_b["feed_info.txt"] = (
        "feed_publisher_name,feed_publisher_url,feed_lang,feed_version\n"
        "Demo Transit,https://example.org,en,2026.2\n"
    )
    f_b["stops.txt"] = (
        "stop_id,stop_name,stop_lat,stop_lon\n"
        "S1,Central Station,60.1719,24.9414\n"
        "S2,Market Square North,60.1677,24.9525\n"
        "S3_NEW,Harbor Terminal B,60.1591,24.9560\n"
    )
    f_b["routes.txt"] = (
        "route_id,agency_id,route_short_name,route_long_name,route_type\n"
        "R1,AG1,10,Central - Harbor,3\n"
        "R3,AG1,30,New Loop,3\n"
    )
    f_b["trips.txt"] = (
        "route_id,service_id,trip_id,direction_id\n"
        "R1,WK,T1,0\n"
        "R1,WK,T1B,0\n"
        "R1,WK,T2,0\n"
        "R1,WK,T_NIGHT,0\n"
        "R3,WK,T4,0\n"
    )
    f_b["stop_times.txt"] = (
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
        "T1,08:00:00,08:00:00,S1,1\n"
        "T1,08:10:00,08:10:00,S2,2\n"
        "T1,08:20:00,08:20:00,S3_NEW,3\n"
        "T1B,08:15:00,08:15:00,S1,1\n"
        "T1B,08:25:00,08:25:00,S2,2\n"
        "T1B,08:35:00,08:35:00,S3_NEW,3\n"
        "T2,08:30:00,08:30:00,S1,1\n"
        "T2,08:40:00,08:40:00,S2,2\n"
        "T2,08:50:00,08:50:00,S3_NEW,3\n"
        "T_NIGHT,24:15:00,24:15:00,S1,1\n"
        "T_NIGHT,24:25:00,24:25:00,S2,2\n"
        "T4,09:00:00,09:00:00,S1,1\n"
        "T4,09:10:00,09:10:00,S2,2\n"
    )

    zip_a = write_gtfs_zip(tmp_path / "a.zip", f_a)
    zip_b = write_gtfs_zip(tmp_path / "b.zip", f_b)

    report = compare_feeds(zip_a, zip_b, DiffConfig(service_date="2026-04-15"))

    assert report.summary.routes_added == 1
    assert report.summary.routes_removed == 1
    assert report.summary.routes_changed == 1
    assert report.summary.trips_a == 4
    assert report.summary.trips_b == 5
    assert report.summary.trips_delta == 1

    # S3 removed, S3_NEW added (NOT silently merged!), S2 moved & renamed, S1 changed departures
    assert report.summary.stops_removed == 1
    assert report.summary.stops_added == 1

    stops_by_id = {s.stop_id: s for s in report.stops}
    assert stops_by_id["S2"].status == "changed"
    assert "stop_name" in stops_by_id["S2"].changed_fields
    assert "coordinates" in stops_by_id["S2"].changed_fields
    assert stops_by_id["S2"].moved_meters is not None and 20.0 <= stops_by_id["S2"].moved_meters <= 25.0

    # Explicit Stop-ID churn ambiguity warning must be present
    churn = [a for a in report.ambiguities if a.code == "STOP_ID_CHURN_SUSPECTED"]
    assert len(churn) == 1
    assert churn[0].details["removed_stop_id"] == "S3"
    assert churn[0].details["added_stop_id"] == "S3_NEW"
    assert churn[0].details["distance_meters"] < 20.0

    # RFC 7946 GeoJSON coordinate order: [lon, lat]
    fc = report_to_stops_geojson(report)
    s2_feat = next(f for f in fc["features"] if f["id"] == "S2")
    lon, lat = s2_feat["geometry"]["coordinates"]
    assert abs(lon - 24.9525) < 1e-6
    assert abs(lat - 60.1677) < 1e-6


def test_invalid_coordinates_flagged_and_excluded_from_geojson(tmp_path: Path) -> None:
    f = base_synthetic_feed()
    f["stops.txt"] += "S_BAD,Broken Stop,240.0,60.17\n"
    z = write_gtfs_zip(tmp_path / "bad_coord.zip", f)

    insp = inspect_feed(z)
    assert insp.invalid_coordinate_stops == 1

    rep = compare_feeds(z, z, DiffConfig(service_date="2026-04-15"))
    coord_warnings = [a for a in rep.ambiguities if a.code == "COORDINATE_OUT_OF_RANGE"]
    assert len(coord_warnings) == 2  # once for feed A, once for feed B
    fc = report_to_stops_geojson(rep, include_unchanged=True)
    assert all(feat["id"] != "S_BAD" for feat in fc["features"])


def test_zip_safety_and_schema_errors(tmp_path: Path) -> None:
    # 1. Corrupt ZIP
    bad_zip = tmp_path / "corrupt.zip"
    bad_zip.write_bytes(b"not a zip file")
    with pytest.raises(ZipSafetyError):
        inspect_feed(bad_zip)

    # 2. Zip-slip path traversal
    slip_zip = tmp_path / "slip.zip"
    with zipfile.ZipFile(slip_zip, "w") as zf:
        zf.writestr("../escape.txt", "evil")
    with pytest.raises(ZipSafetyError):
        inspect_feed(slip_zip)

    # 3. Size guard
    valid_zip = write_gtfs_zip(tmp_path / "valid.zip", base_synthetic_feed())
    with pytest.raises(ZipSafetyError):
        inspect_feed(valid_zip, limits=ZipLimits(max_uncompressed_bytes=50))

    # 4. Missing required GTFS file
    missing = base_synthetic_feed()
    del missing["stop_times.txt"]
    missing_zip = write_gtfs_zip(tmp_path / "missing.zip", missing)
    with pytest.raises(GTFSSchemaError):
        inspect_feed(missing_zip)


def test_reproducibility_and_cli_bundle_export(tmp_path: Path) -> None:
    zip_a = write_gtfs_zip(tmp_path / "a.zip", base_synthetic_feed())
    rep1 = report_to_json(compare_feeds(zip_a, zip_a, DiffConfig(day_type="weekday")))
    rep2 = report_to_json(compare_feeds(zip_a, zip_a, DiffConfig(day_type="weekday")))
    assert rep1 == rep2

    out_dir = tmp_path / "bundle"
    rc = cli_main(["diff", str(zip_a), str(zip_a), "--date", "2026-04-15", "--out-dir", str(out_dir)])
    assert rc == 0
    for fname in ("diff_report.json", "routes_diff.csv", "stops_diff.csv", "stops_diff.geojson", "report.html"):
        assert (out_dir / fname).exists()
    parsed = json.loads((out_dir / "diff_report.json").read_text(encoding="utf-8"))
    assert parsed["summary"]["trips_delta"] == 0


def test_shapes_geojson_and_gtfs_validator_attachment(tmp_path: Path) -> None:
    f_a = base_synthetic_feed()
    f_b = base_synthetic_feed()
    f_b["routes.txt"] += "R_NEW,AG1,99,Waterfront Shuttle,3\n"
    f_b["trips.txt"] = (
        "route_id,service_id,trip_id,direction_id,shape_id\n"
        "R1,WK,T1,0,SH1\n"
        "R_NEW,WK,T_NEW,0,SH_NEW\n"
    )
    f_b["stop_times.txt"] += "T_NEW,11:00:00,11:00:00,S1,1\nT_NEW,11:10:00,11:10:00,S3,2\n"
    f_b["shapes.txt"] = (
        "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
        "SH_NEW,60.1719,24.9414,1\n"
        "SH_NEW,60.1590,24.9560,2\n"
    )

    zip_a = write_gtfs_zip(tmp_path / "a.zip", f_a)
    zip_b = write_gtfs_zip(tmp_path / "b.zip", f_b)

    val_report = tmp_path / "validator_report.json"
    val_report.write_text(
        json.dumps(
            {
                "notices": [
                    {"code": "missing_feed_info_date", "severity": "WARNING", "totalNotices": 1},
                    {"code": "stop_time_timepoint_without_times", "severity": "ERROR", "totalNotices": 2},
                ]
            }
        ),
        encoding="utf-8",
    )

    rep = compare_feeds(
        zip_a,
        zip_b,
        DiffConfig(service_date="2026-04-15"),
        validator_report_b=val_report,
    )
    assert rep.feed_b.validator_summary is not None
    assert rep.feed_b.validator_summary["error_count"] == 2
    assert rep.feed_b.validator_summary["warning_count"] == 1
    assert rep.feed_b.validation_status == "warnings"

    routes_fc = build_routes_diff_geojson(zip_a, zip_b, rep, status_filter="added")
    assert routes_fc["type"] == "FeatureCollection"
    assert len(routes_fc["features"]) == 1
    feat = routes_fc["features"][0]
    assert feat["id"] == "R_NEW"
    assert feat["geometry"]["type"] == "LineString"
    assert feat["geometry"]["coordinates"] == [[24.9414, 60.1719], [24.956, 60.159]]


def test_frequencies_txt_emits_explicit_warning_and_churn_is_capped(tmp_path: Path) -> None:
    f_a = base_synthetic_feed()
    f_b = base_synthetic_feed()
    f_b["frequencies.txt"] = "trip_id,start_time,end_time,headway_secs\nT1,06:00:00,22:00:00,600\n"

    # Also test H1: 600 co-located removed/added stops must stay bounded (<= 500 warnings + truncation notice)
    extra_a = "".join(f"OLD_{i},Old {i},60.1700,24.9400\n" for i in range(600))
    extra_b = "".join(f"NEW_{i},New {i},60.1700,24.9400\n" for i in range(600))
    f_a["stops.txt"] += extra_a
    f_b["stops.txt"] += extra_b

    zip_a = write_gtfs_zip(tmp_path / "fa.zip", f_a)
    zip_b = write_gtfs_zip(tmp_path / "fb.zip", f_b)
    rep = compare_feeds(zip_a, zip_b, DiffConfig(service_date="2026-04-15"))

    codes = [a.code for a in rep.ambiguities]
    assert "FREQUENCIES_TXT_NOT_EXPANDED" in codes
    assert codes.count("STOP_ID_CHURN_SUSPECTED") == 500
    assert "STOP_ID_CHURN_WARNINGS_TRUNCATED" in codes


def test_date_config_validation_and_attribution_export(tmp_path: Path) -> None:
    # M3: reject one-sided or conflicting date options
    with pytest.raises(ValueError):
        DiffConfig(service_date_a="2026-04-15")
    with pytest.raises(ValueError):
        DiffConfig(service_date="2026-04-15", day_type="weekday")
    with pytest.raises(ValueError):
        DiffConfig(service_date="2026-04-15", service_date_a="2026-04-15", service_date_b="2026-04-16")

    # M6: attribution + publisher appear in GeoJSON and HTML footer
    z = write_gtfs_zip(tmp_path / "f.zip", base_synthetic_feed())
    credit = "Contains data from Helsinki Region Transport (HSL), licensed under CC BY 4.0."
    rep = compare_feeds(z, z, DiffConfig(service_date="2026-04-15"), attribution=credit)
    bundle = write_diff_bundle(rep, tmp_path / "out_attr")
    geo = json.loads(bundle["geojson"].read_text(encoding="utf-8"))
    html_text = bundle["html"].read_text(encoding="utf-8")
    assert geo["metadata"]["attribution"] == credit
    assert geo["metadata"]["publishers"]["feed_a"]["name"] == "Demo Transit"
    assert credit in html_text
    assert "Demo Transit" in html_text
