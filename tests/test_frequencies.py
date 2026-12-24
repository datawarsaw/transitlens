"""Tests for deterministic GTFS frequencies.txt headway expansion."""

from __future__ import annotations

from pathlib import Path

from tests.conftest import base_synthetic_feed, write_gtfs_zip
from transitlens.diff import compare_feeds
from transitlens.models import DiffConfig


def test_frequencies_txt_expands_exact_trips_departures_and_headway(tmp_path: Path) -> None:
    f_a = base_synthetic_feed()
    f_b = base_synthetic_feed()
    # Feed B converts T1 (3 stops: S1, S2, S3) into a 10-minute headway service from 06:00:00 to 07:00:00
    # -> 6 instances (06:00, 06:10, 06:20, 06:30, 06:40, 06:50) replacing the single T1 instance (+5 trips, +15 departures)
    f_b["frequencies.txt"] = "trip_id,start_time,end_time,headway_secs\nT1,06:00:00,07:00:00,600\n"

    zip_a = write_gtfs_zip(tmp_path / "fa.zip", f_a)
    zip_b = write_gtfs_zip(tmp_path / "fb.zip", f_b)

    rep = compare_feeds(zip_a, zip_b, DiffConfig(service_date="2026-04-15"))
    assert rep.summary.trips_a == 4
    assert rep.summary.trips_b == 9  # 4 - 1 + 6
    assert rep.summary.trips_delta == 5
    assert rep.summary.departures_delta == 15  # +5 trips * 3 stops

    freq_notes = [a for a in rep.ambiguities if a.code == "FREQUENCIES_TXT_EXPANDED"]
    assert len(freq_notes) == 1
    assert freq_notes[0].details["expanded_trip_instances"] == 6

    # Time window 06:00..06:30 should capture exactly 3 expanded trips (06:00, 06:10, 06:20)
    win_rep = compare_feeds(
        zip_a,
        zip_b,
        DiffConfig(
            service_date="2026-04-15",
            time_window_start="06:00:00",
            time_window_end="06:30:00",
        ),
    )
    assert win_rep.summary.trips_a == 0
    assert win_rep.summary.trips_b == 3
