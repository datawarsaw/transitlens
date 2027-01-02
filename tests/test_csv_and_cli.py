"""Tests for the CSV formula-injection guard and friendly CLI error handling."""

from __future__ import annotations

import csv
from pathlib import Path

from tests.conftest import base_synthetic_feed, write_gtfs_zip
from transitlens.cli import main as cli_main
from transitlens.diff import compare_feeds
from transitlens.export import _sanitize_csv_cell, write_diff_bundle
from transitlens.models import DiffConfig

# Payloads avoid commas/pipes/quotes so the synthetic GTFS CSV stays parseable;
# the guard only cares about the leading character.
HYPERLINK_PAYLOAD = "=HYPERLINK(https://evil.example)"
HYPERLINK_PAYLOAD_CSV_FIELD = HYPERLINK_PAYLOAD
SUM_PAYLOAD = "@SUM(1+1)"
PLUS_PAYLOAD = "+SUM(2+2)"
MINUS_PAYLOAD = "-SUM(2+2)"
TAB_PAYLOAD = "\tTabbed Stop"


def _read_csv(path: Path) -> list[dict[str, str]]:
    with path.open("r", encoding="utf-8", newline="") as f:
        return list(csv.DictReader(f))


def _row_by_id(rows: list[dict[str, str]], key: str, value: str) -> dict[str, str]:
    for row in rows:
        if row[key] == value:
            return row
    raise AssertionError(f"no row with {key}={value!r} in {rows}")


def _malicious_feed_a() -> dict[str, str]:
    """Feed A with six weekday trips on R1 so a trimmed Feed B yields trips_delta == -5."""
    feed = base_synthetic_feed()
    feed["trips.txt"] = (
        "route_id,service_id,trip_id,direction_id\n"
        "R1,WK,T1,0\n"
        "R1,WK,T2,0\n"
        "R1,WK,T_NIGHT,0\n"
        "R1,WK,T4,0\n"
        "R1,WK,T5,0\n"
        "R1,WK,T6,0\n"
        "R2,WK,T3,0\n"
        "R1,SAT,T_SAT,0\n"
    )
    feed["stop_times.txt"] = (
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
        "T1,08:00:00,08:00:00,S1,1\n"
        "T2,08:30:00,08:30:00,S1,1\n"
        "T_NIGHT,24:15:00,24:15:00,S1,1\n"
        "T4,09:00:00,09:00:00,S1,1\n"
        "T5,09:30:00,09:30:00,S1,1\n"
        "T6,10:00:00,10:00:00,S1,1\n"
        "T3,09:00:00,09:00:00,S2,1\n"
        "T_SAT,10:00:00,10:00:00,S1,1\n"
    )
    return feed


def _malicious_feed_b() -> dict[str, str]:
    """Feed B with formula-injection payloads in text fields and only one R1 weekday trip."""
    feed = base_synthetic_feed()
    feed["routes.txt"] = (
        "route_id,agency_id,route_short_name,route_long_name,route_type\n"
        f"R1,AG1,{HYPERLINK_PAYLOAD_CSV_FIELD},Central - Harbor,3\n"
        f"R2,AG1,20,{SUM_PAYLOAD},3\n"
    )
    feed["stops.txt"] = (
        "stop_id,stop_name,stop_lat,stop_lon\n"
        f"S1,{PLUS_PAYLOAD},60.1719,24.9414\n"
        f"S2,{MINUS_PAYLOAD},60.1675,24.9525\n"
        f"S3,{TAB_PAYLOAD},60.1590,24.9560\n"
    )
    # Keep only T1 on R1 for the comparison weekday (2026-04-15, a Wednesday).
    feed["trips.txt"] = (
        "route_id,service_id,trip_id,direction_id\n"
        "R1,WK,T1,0\n"
        "R1,SAT,T_SAT,0\n"
    )
    feed["stop_times.txt"] = (
        "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
        "T1,08:00:00,08:00:00,S1,1\n"
        "T_SAT,10:00:00,10:00:00,S1,1\n"
    )
    return feed


def _build_report(tmp_path: Path):
    feed_a = write_gtfs_zip(tmp_path / "a.zip", _malicious_feed_a())
    feed_b = write_gtfs_zip(tmp_path / "b.zip", _malicious_feed_b())
    return compare_feeds(feed_a, feed_b, DiffConfig(service_date="2026-04-15"))


def test_sanitize_csv_cell_prefixes_dangerous_leading_chars() -> None:
    assert _sanitize_csv_cell("=1+1") == "'=1+1"
    assert _sanitize_csv_cell("+1") == "'+1"
    assert _sanitize_csv_cell("-1") == "'-1"
    assert _sanitize_csv_cell("@SUM(1)") == "'@SUM(1)"
    assert _sanitize_csv_cell("\tX") == "'\tX"
    assert _sanitize_csv_cell("\rX") == "'\rX"
    assert _sanitize_csv_cell("plain") == "plain"
    assert _sanitize_csv_cell("") == ""
    assert _sanitize_csv_cell("=1+1", enabled=False) == "=1+1"


def test_csv_export_sanitizes_text_columns_by_default(tmp_path: Path) -> None:
    report = _build_report(tmp_path)
    out = write_diff_bundle(report, tmp_path / "out_default")

    routes = _read_csv(out["routes_csv"])
    r1 = _row_by_id(routes, "route_id", "R1")
    assert r1["route_short_name"] == "'" + HYPERLINK_PAYLOAD
    r2 = _row_by_id(routes, "route_id", "R2")
    assert r2["route_long_name"] == "'" + SUM_PAYLOAD

    stops = _read_csv(out["stops_csv"])
    assert _row_by_id(stops, "stop_id", "S1")["stop_name"] == "'" + PLUS_PAYLOAD
    assert _row_by_id(stops, "stop_id", "S2")["stop_name"] == "'" + MINUS_PAYLOAD
    assert _row_by_id(stops, "stop_id", "S3")["stop_name"] == "'" + TAB_PAYLOAD


def test_csv_export_leaves_numeric_columns_unquoted(tmp_path: Path) -> None:
    report = _build_report(tmp_path)
    out = write_diff_bundle(report, tmp_path / "out_numeric")

    routes = _read_csv(out["routes_csv"])
    r1 = _row_by_id(routes, "route_id", "R1")
    assert r1["trips_delta"] == "-5"  # 6 weekday trips in A -> 1 in B
    assert not r1["trips_delta"].startswith("'")
    assert r1["departures_delta"] == str(int(r1["departures_delta"]))
    assert not r1["departures_delta"].startswith("'")

    stops = _read_csv(out["stops_csv"])
    for row in stops:
        for col in ("stop_lat_a", "stop_lon_a", "stop_lat_b", "stop_lon_b", "moved_meters",
                    "departures_a", "departures_b", "departures_delta"):
            assert not row[col].startswith("'"), f"{col} unexpectedly quoted: {row[col]!r}"


def test_csv_export_sanitize_false_preserves_raw_text(tmp_path: Path) -> None:
    report = _build_report(tmp_path)
    out = write_diff_bundle(report, tmp_path / "out_raw", sanitize_csv=False)

    routes = _read_csv(out["routes_csv"])
    assert _row_by_id(routes, "route_id", "R1")["route_short_name"] == HYPERLINK_PAYLOAD
    assert _row_by_id(routes, "route_id", "R2")["route_long_name"] == SUM_PAYLOAD

    stops = _read_csv(out["stops_csv"])
    assert _row_by_id(stops, "stop_id", "S1")["stop_name"] == PLUS_PAYLOAD
    assert _row_by_id(stops, "stop_id", "S2")["stop_name"] == MINUS_PAYLOAD
    assert _row_by_id(stops, "stop_id", "S3")["stop_name"] == TAB_PAYLOAD


def test_cli_diff_raw_csv_flag_preserves_raw_text(tmp_path: Path, capsys) -> None:
    feed_a = write_gtfs_zip(tmp_path / "a.zip", _malicious_feed_a())
    feed_b = write_gtfs_zip(tmp_path / "b.zip", _malicious_feed_b())
    out_dir = tmp_path / "out_raw_cli"

    rc = cli_main(
        ["diff", str(feed_a), str(feed_b), "--date", "2026-04-15",
         "--out-dir", str(out_dir), "--raw-csv"]
    )
    assert rc == 0
    capsys.readouterr()
    routes = _read_csv(out_dir / "routes_diff.csv")
    assert _row_by_id(routes, "route_id", "R1")["route_short_name"] == HYPERLINK_PAYLOAD


def test_cli_diff_default_sanitizes_csv_output(tmp_path: Path, capsys) -> None:
    feed_a = write_gtfs_zip(tmp_path / "a.zip", _malicious_feed_a())
    feed_b = write_gtfs_zip(tmp_path / "b.zip", _malicious_feed_b())
    out_dir = tmp_path / "out_sanitized_cli"

    rc = cli_main(["diff", str(feed_a), str(feed_b), "--date", "2026-04-15", "--out-dir", str(out_dir)])
    assert rc == 0
    capsys.readouterr()
    routes = _read_csv(out_dir / "routes_diff.csv")
    assert _row_by_id(routes, "route_id", "R1")["route_short_name"] == "'" + HYPERLINK_PAYLOAD


def test_cli_inspect_missing_file_returns_clean_error(tmp_path: Path, capsys) -> None:
    rc = cli_main(["inspect", str(tmp_path / "nonexistent.zip")])
    captured = capsys.readouterr()
    assert rc == 1
    assert captured.err.startswith("Error: ")
    assert "nonexistent.zip" in captured.err
    assert "Traceback" not in captured.err


def test_cli_diff_invalid_shared_date_returns_clean_error(tmp_path: Path, capsys) -> None:
    feed = write_gtfs_zip(tmp_path / "v1.zip", base_synthetic_feed())
    rc = cli_main(["diff", str(feed), str(feed), "--date", "not-a-date"])
    captured = capsys.readouterr()
    assert rc == 1
    assert captured.err.startswith("Error: ")
    assert "Traceback" not in captured.err


def test_cli_diff_invalid_date_combination_returns_clean_error(tmp_path: Path, capsys) -> None:
    feed = write_gtfs_zip(tmp_path / "v1.zip", base_synthetic_feed())
    rc = cli_main(
        ["diff", str(feed), str(feed), "--date-a", "2026-04-15", "--date-b", "2026-13-99"]
    )
    captured = capsys.readouterr()
    assert rc == 1
    assert captured.err.startswith("Error: ")
    assert "Traceback" not in captured.err


def test_cli_diff_invalid_time_window_returns_clean_error(tmp_path: Path, capsys) -> None:
    feed = write_gtfs_zip(tmp_path / "v1.zip", base_synthetic_feed())
    rc = cli_main(
        ["diff", str(feed), str(feed), "--date", "2026-04-15",
         "--window-start", "10:00:00", "--window-end", "09:00:00"]
    )
    captured = capsys.readouterr()
    assert rc == 1
    assert captured.err.startswith("Error: ")
    assert "Traceback" not in captured.err


def test_quoted_text_does_not_shift_or_alter_columns(tmp_path: Path) -> None:
    """Doubled quotes, commas and line breaks before an ID column once moved or broke the values."""
    plain = base_synthetic_feed()
    for number, text in enumerate(('"Via ""Old"", then north"', '"""Old"" town"', '"Two\nlines"', "a;b|c", "it's #1")):
        feed = dict(plain)
        header, *rows = plain["trips.txt"].splitlines()
        feed["trips.txt"] = "\n".join([f"trip_headsign,{header}", *(f"{text},{row}" for row in rows)]) + "\n"
        feed["stops.txt"] = plain["stops.txt"].replace("Central Station", text)
        folder = tmp_path / f"100%s it's {number}"
        folder.mkdir()
        report = compare_feeds(
            write_gtfs_zip(folder / "a.zip", plain),
            write_gtfs_zip(folder / "b.zip", feed),
            DiffConfig(service_date="2026-02-04"),
        )
        assert report.summary.trips_a == report.summary.trips_b > 0
        assert report.summary.departures_a == report.summary.departures_b > 0
        assert report.summary.routes_unchanged == 2
        stop = next(record for record in report.stops if record.stop_id == "S1")
        assert stop.stop_name == next(csv.reader(text.splitlines(keepends=True), strict=True))[0]
        assert (stop.stop_lat_b, stop.stop_lon_b) == (60.1719, 24.9414)
