"""Shared offline synthetic GTFS fixture builders for TransitLens tests."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path
from typing import Mapping


def write_gtfs_zip(path: Path, files: Mapping[str, str]) -> Path:
    """Create a deterministic GTFS ZIP archive from filename -> CSV text."""
    with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for name in sorted(files.keys()):
            zi = zipfile.ZipInfo(filename=name, date_time=(2026, 1, 1, 0, 0, 0))
            zf.writestr(zi, files[name].encode("utf-8"))
    return path


def base_synthetic_feed() -> dict[str, str]:
    """Return a clean baseline synthetic GTFS feed (Helsinki-area coordinates, WGS84)."""
    return {
        "agency.txt": (
            "agency_id,agency_name,agency_url,agency_timezone\n"
            "AG1,Demo Transit,https://example.org,Europe/Helsinki\n"
        ),
        "feed_info.txt": (
            "feed_publisher_name,feed_publisher_url,feed_lang,feed_version\n"
            "Demo Transit,https://example.org,en,2026.1\n"
        ),
        "stops.txt": (
            "stop_id,stop_name,stop_lat,stop_lon\n"
            "S1,Central Station,60.1719,24.9414\n"
            "S2,Market Square,60.1675,24.9525\n"
            "S3,Harbor Terminal,60.1590,24.9560\n"
        ),
        "routes.txt": (
            "route_id,agency_id,route_short_name,route_long_name,route_type\n"
            "R1,AG1,10,Central - Harbor,3\n"
            "R2,AG1,20,Central - Market Express,3\n"
        ),
        "calendar.txt": (
            "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
            "WK,1,1,1,1,1,0,0,20260101,20261231\n"
            "SAT,0,0,0,0,0,1,0,20260101,20261231\n"
        ),
        "calendar_dates.txt": (
            "service_id,date,exception_type\n"
            "WK,20260501,2\n"
            "SAT,20260501,1\n"
        ),
        "trips.txt": (
            "route_id,service_id,trip_id,direction_id\n"
            "R1,WK,T1,0\n"
            "R1,WK,T2,0\n"
            "R1,WK,T_NIGHT,0\n"
            "R2,WK,T3,0\n"
            "R1,SAT,T_SAT,0\n"
        ),
        "stop_times.txt": (
            "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
            "T1,08:00:00,08:00:00,S1,1\n"
            "T1,08:10:00,08:10:00,S2,2\n"
            "T1,08:20:00,08:20:00,S3,3\n"
            "T2,08:30:00,08:30:00,S1,1\n"
            "T2,08:40:00,08:40:00,S2,2\n"
            "T2,08:50:00,08:50:00,S3,3\n"
            "T_NIGHT,24:15:00,24:15:00,S1,1\n"
            "T_NIGHT,24:25:00,24:25:00,S2,2\n"
            "T3,09:00:00,09:00:00,S1,1\n"
            "T3,09:12:00,09:12:00,S2,2\n"
            "T_SAT,10:00:00,10:00:00,S1,1\n"
            "T_SAT,10:15:00,10:15:00,S3,2\n"
        ),
    }
