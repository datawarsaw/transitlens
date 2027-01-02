"""Parse and validate the TransitLens workbook, then export a local GTFS feed.

Five worksheets are required, in this order: Agency, Stops, Routes, Service dates, Times.
Up to two optional worksheets may follow, in this order:

* Trips (Trip, route_id, service_id) gives every trip column in Times one route and one
  service. It is needed for several routes or services, and lets a stop have several
  rows in Times (loops). Without it, a workbook has one route and one service.
* Calendar (service_id, monday ... sunday, start_date, end_date) runs a service weekly.
  Weekdays are 0 or 1 and end_date is included.

Service dates may have a third column, exception_type: 1 adds the date, 2 removes it from
the service's Calendar. Without the column every date is added.

In Times, "-" means that the trip skips the stop. An empty cell is always an error.
"""

from __future__ import annotations

import csv
import re
from datetime import date, datetime, time, timedelta
from decimal import Decimal
from io import BytesIO, StringIO
from urllib.parse import urlsplit
from xml.etree import ElementTree
from zipfile import ZIP_STORED, ZipFile, ZipInfo
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

from openpyxl import load_workbook
from openpyxl.utils.cell import column_index_from_string, get_column_letter


_HEADERS = {
    "Agency": ("agency_id", "agency_name", "agency_url", "agency_timezone"),
    "Stops": ("stop_id", "stop_name", "stop_lat", "stop_lon"),
    "Routes": ("route_id", "route_short_name", "route_type"),
    "Service dates": ("service_id", "date"),
    "Times": ("Stop ID", "Stop"),
    "Trips": ("Trip", "route_id", "service_id"),
    "Calendar": ("service_id", "monday", "tuesday", "wednesday", "thursday", "friday",
                 "saturday", "sunday", "start_date", "end_date"),
}
REQUIRED_SHEETS = ("Agency", "Stops", "Routes", "Service dates", "Times")
OPTIONAL_SHEETS = ("Trips", "Calendar")
_EXCEPTION_TYPE = "exception_type"  # Optional third column of Service dates.
_SKIP = "-"  # A trip does not serve this row of Times.
_DASHES = {"\u2010", "\u2011", "\u2012", "\u2013", "\u2014", "\u2212"}
_IDS = {"Agency": {1}, "Stops": {1}, "Routes": {1}, "Service dates": {1}, "Times": {1},
        "Trips": {2, 3}, "Calendar": {1}}
_DATES = {"Service dates": {2}, "Calendar": {9, 10}}
_MAX_UPLOAD = 8 * 1024 * 1024
_MAX_UNCOMPRESSED = 24 * 1024 * 1024
_MAX_ZIP_MEMBERS = 128
_MAX_ROWS = 10_001  # Includes the header.
_MAX_COLUMNS = 130  # 128 trips, plus stop ID and name.
_MAX_CELLS = 150_000
_MAX_TEXT = 4096
_SML = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
_COORD = re.compile(r"([A-Z]{1,3})([1-9][0-9]{0,6})")
_CLOCK = re.compile(r"([0-9]{1,2}):([0-5][0-9])(?::([0-5][0-9]))?")
_NUMBER = re.compile(r"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]{1,4})?")
_INVALID_TEXT = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")
_EMPTY_ROW: list[str] = []


def _check_worksheet(xml: BytesIO) -> None:
    # Check actual coordinates before openpyxl can materialize sparse or oversized rows.
    events = ElementTree.iterparse(xml, events=("start", "end"))
    _, root = next(events)
    if root.tag != _SML + "worksheet":
        return
    row = col = area = last_row = 0
    for event, node in events:
        if event == "start" and node.tag == _SML + "row":
            row = int(node.get("r", str(last_row + 1)))
            if not last_row < row <= _MAX_ROWS:
                raise ValueError(f"Worksheet rows must be in order and within 1–{_MAX_ROWS:,}.")
            last_row, col = row, 0
        elif event == "start" and node.tag == _SML + "c":
            coord = node.get("r")
            next_col = col + 1
            if coord is not None:
                match = _COORD.fullmatch(coord)
                if match is None or int(match[2]) != row:
                    raise ValueError(f"Invalid worksheet cell address: {coord[:40]}.")
                next_col = column_index_from_string(match[1])
            if row == 0 or not col < next_col <= _MAX_COLUMNS:
                raise ValueError(f"Worksheet columns must be in order and within 1–{_MAX_COLUMNS}.")
            col = next_col
        elif event == "end":
            if node.tag == _SML + "row":
                area += col
                if area > _MAX_CELLS:
                    raise ValueError("A worksheet has too many cells.")
            node.clear()


def _check_package(data: bytes) -> None:
    with ZipFile(BytesIO(data)) as archive:
        members = archive.infolist()
        if len(members) > _MAX_ZIP_MEMBERS:
            raise ValueError("The workbook ZIP contains too many files.")
        names = {member.filename for member in members}
        if len(names) != len(members):
            raise ValueError("The workbook ZIP contains duplicate file names.")
        if "[Content_Types].xml" not in names:
            raise ValueError("The ZIP is not an Excel .xlsx workbook.")
        if sum(member.file_size for member in members) > _MAX_UNCOMPRESSED:
            raise ValueError("The workbook expands beyond the 24 MiB limit.")
        for member in members:
            if member.flag_bits & 1 or member.compress_type not in (0, 8):
                raise ValueError("The workbook ZIP uses encryption or unsupported compression.")
            payload = archive.read(member)  # Also checks ZIP member integrity.
            # XML may use UTF-16; stripping NULs also catches UTF-16 declarations.
            probe = payload.replace(b"\x00", b"")
            if b"<!DOCTYPE" in probe or b"<!ENTITY" in probe:
                raise ValueError("XML document types and entity declarations are not allowed in workbooks.")
            if member.filename.lower().endswith((".xml", ".rels")) or probe.lstrip(
                b"\xef\xbb\xbf\xff\xfe \t\r\n"
            ).startswith(b"<"):
                _check_worksheet(BytesIO(payload))


def _native_text(cell, sheet: str, row: int, col: int) -> str:
    value = cell.value
    if value is None:
        return ""
    location = f"{sheet}!{get_column_letter(col)}{row}"
    if cell.data_type in ("f", "e"):
        raise ValueError(f"{location}: formulas and Excel error values are not supported; use a literal value.")
    if row > 1 and col in _DATES.get(sheet, ()):
        if isinstance(value, datetime) and value.time() == time():
            value = value.date()
        if isinstance(value, date) and not isinstance(value, datetime):
            return f"{value.year:04d}{value.month:02d}{value.day:02d}"
    if row > 1 and sheet == "Times" and col >= 3:
        if isinstance(value, time):
            return value.isoformat()
        if isinstance(value, timedelta) and value >= timedelta(0) and not value.microseconds:
            return _gtfs_time(value.days * 86400 + value.seconds)
    if row > 1 and col in _IDS[sheet] and type(value) in (int, float):
        # Excel displays numeric IDs such as 1 with format 000 as 001.
        pattern = cell.number_format.split(";")
        fmt = pattern[2] if value == 0 and len(pattern) >= 3 else pattern[0]
        if 0 <= value and value == int(value) and re.fullmatch(r"0{1,128}", fmt):
            return str(int(value)).zfill(len(fmt))
    if type(value) is float and value.is_integer():
        return str(int(value))
    return str(value)


def parse_xlsx(data: bytes) -> dict[str, list[list[str]]]:
    """Read an .xlsx workbook as JSON-safe, editable text rows, including headers."""
    if not isinstance(data, bytes) or not data:
        raise ValueError("Provide a nonempty .xlsx file as bytes.")
    if len(data) > _MAX_UPLOAD:
        raise ValueError("The .xlsx file exceeds the 8 MiB upload limit.")
    try:
        _check_package(data)
        workbook = load_workbook(BytesIO(data), read_only=True, data_only=False, keep_links=False)
        try:
            names = workbook.sheetnames
            expected = [*REQUIRED_SHEETS, *(name for name in OPTIONAL_SHEETS if name in names)]
            if names != expected or len(workbook.worksheets) != len(expected):
                raise ValueError("Expected five worksheets in order: Agency, Stops, Routes, Service dates, Times; "
                                 "then, if used, Trips and Calendar.")
            result = {}
            cell_count = 0
            for sheet in workbook.worksheets:
                # Cached worksheet dimensions can be stale. Coordinates were checked above.
                sheet.reset_dimensions()
                rows = []
                for r, raw in enumerate(sheet.iter_rows(), 1):
                    if r > _MAX_ROWS or len(raw) > _MAX_COLUMNS:
                        raise ValueError(f"{sheet.title} exceeds the worksheet size limit.")
                    cell_count += len(raw)
                    if cell_count > _MAX_CELLS:
                        raise ValueError("The workbook has too many cells.")
                    row = []
                    for c, cell in enumerate(raw, 1):
                        text = _native_text(cell, sheet.title, r, c)
                        if len(text) > _MAX_TEXT:
                            raise ValueError(f"{sheet.title}!{get_column_letter(c)}{r} exceeds {_MAX_TEXT:,} characters.")
                        row.append(text)
                    while row and row[-1] == "":
                        row.pop()
                    rows.append(row)
                while len(rows) > 1 and not rows[-1]:
                    rows.pop()
                result[sheet.title] = rows
            return result
        finally:
            workbook.close()
    except ValueError:
        raise
    except Exception as exc:
        # ZIP, XML and openpyxl expose different exceptions for malformed packages.
        raise ValueError("Could not read the file as a valid .xlsx workbook.") from exc


def _value(row: list[str], col: int) -> str:
    return row[col - 1] if col <= len(row) else ""


def _time_seconds(value: str) -> int | None:
    match = _CLOCK.fullmatch(value)
    if not match:
        return None
    return int(match[1]) * 3600 + int(match[2]) * 60 + int(match[3] or "0")


def _gtfs_time(seconds: int) -> str:
    hours, remainder = divmod(seconds, 3600)
    minutes, seconds = divmod(remainder, 60)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}"


def _parse_date(value: str) -> date | None:
    if not re.fullmatch(r"[0-9]{8}", value):
        return None
    try:
        return date(int(value[:4]), int(value[4:6]), int(value[6:]))
    except ValueError:
        return None


def _calendar_dates(row: list[str]) -> tuple[tuple[bool, ...], date, date] | None:
    """Read a valid Calendar row as (Monday to Sunday, first day, last day)."""
    days = [_value(row, c) for c in range(2, 9)]
    start, end = _parse_date(_value(row, 9)), _parse_date(_value(row, 10))
    if start is None or end is None or end < start or any(day not in ("0", "1") for day in days):
        return None
    return tuple(day == "1" for day in days), start, end


def _runs(calendar: tuple[tuple[bool, ...], date, date], day: date) -> bool:
    weekdays, start, end = calendar
    return start <= day <= end and weekdays[day.weekday()]


def _day_count(calendar: tuple[tuple[bool, ...], date, date]) -> int:
    weekdays, start, end = calendar
    weeks, extra = divmod((end - start).days + 1, 7)
    return weeks * sum(weekdays) + sum(weekdays[(start.weekday() + i) % 7] for i in range(extra))


def _url_is_valid(value: str) -> bool:
    if any(char.isspace() for char in value) or "\\" in value:
        return False
    try:
        url = urlsplit(value)
        return url.scheme in ("http", "https") and bool(url.hostname) and (
            url.port is None or url.port != 0
        )
    except ValueError:
        return False


def _timezone_issue(value: str) -> str | None:
    try:
        ZoneInfo(value)
    except (ZoneInfoNotFoundError, ValueError):
        if value not in ("Europe/Warsaw", "UTC") and not available_timezones():
            return "This Python installation has no IANA timezone database to verify this value."
        if value not in ("Europe/Warsaw", "UTC"):
            return "Enter an IANA timezone such as Europe/Warsaw."
    return None


def validate(book: dict[str, list[list[str]]]) -> list[dict[str, str | None]]:
    """Return blocking diagnostics without editing the workbook."""
    errors = []

    def issue(sheet, row, col, code, message, suggestion=None):
        errors.append(dict(sheet=sheet, cell=f"{get_column_letter(col)}{row}", code=code,
                           message=message, suggestion=suggestion))

    if not isinstance(book, dict):
        issue("Agency", 1, 1, "workbook", "Expected a workbook with five worksheets.")
        return errors
    for name in book.keys() - _HEADERS.keys():
        issue(str(name), 1, 1, "extra_sheet", "This worksheet is not part of the workbook template.")

    cell_count = 0
    for sheet, fixed in _HEADERS.items():
        if sheet not in book:
            if sheet in OPTIONAL_SHEETS:
                continue
            issue(sheet, 1, 1, "missing_sheet", f"Missing the {sheet} worksheet.")
            continue
        rows = book[sheet]
        if not isinstance(rows, list) or len(rows) > _MAX_ROWS:
            issue(sheet, 1, 1, "size", f"Expected a list of up to {_MAX_ROWS:,} rows.")
            continue
        bad_row = False
        for r, row in enumerate(rows, 1):
            if not isinstance(row, list) or len(row) > _MAX_COLUMNS:
                issue(sheet, r, 1, "size", f"Expected a list of up to {_MAX_COLUMNS} cells.")
                bad_row = True
                continue
            cell_count += len(row)
            if cell_count > _MAX_CELLS:
                issue(sheet, r, 1, "size", "The workbook has too many cells.")
                return errors
            for c, value in enumerate(row, 1):
                if not isinstance(value, str) or len(value) > _MAX_TEXT or _INVALID_TEXT.search(value):
                    issue(sheet, r, c, "text", f"Use plain text of up to {_MAX_TEXT:,} characters, without control characters.")
                    bad_row = True
        if bad_row:
            continue
        header = rows[0] if rows else _EMPTY_ROW
        expected = fixed
        if sheet == "Times":
            expected += tuple(f"Trip {i:02d}" for i in range(1, max(3, len(header)) - 1))
        elif sheet == "Service dates" and _value(header, 3) == _EXCEPTION_TYPE:
            expected += (_EXCEPTION_TYPE,)
        for c, value in enumerate(expected, 1):
            if _value(header, c) != value:
                issue(sheet, 1, c, "header", f"Expected the header {value!r}.", value)
        if len(header) > len(expected):
            issue(sheet, 1, len(expected) + 1, "extra_column", "Remove the unexpected column.")
        for r, row in enumerate(rows[1:], 2):
            if len(row) > len(expected):
                issue(sheet, r, len(expected) + 1, "extra_column", "Remove the cell without a matching header.")
    if errors:
        return errors  # Do not interpret data under mismatched or unsafe headers.

    def required(sheet, row, col, label, identifier=False):
        value = _value(book[sheet][row - 1], col)
        if not value.strip():
            issue(sheet, row, col, "required", f"Enter {label}.")
            return ""
        if identifier and value != value.strip():
            issue(sheet, row, col, "id_whitespace", "An ID cannot start or end with whitespace.")
            return ""
        return value

    has_trips, has_calendar = "Trips" in book, "Calendar" in book
    limits = [("Agency", 1, 1), ("Routes", 1, None if has_trips else 1), ("Stops", 2, None),
              ("Service dates", 0 if has_calendar else 1, None), ("Times", 2, None)]
    if has_calendar:
        limits.append(("Calendar", 1, None))
    for sheet, minimum, maximum in limits:
        count = len(book[sheet]) - 1
        if count < minimum:
            issue(sheet, max(count, 0) + 2, 1, "row_count", f"Enter at least {minimum} data row(s).")
        if maximum is not None and count > maximum:
            issue(sheet, maximum + 2, 1, "row_count", "This template allows only one data row here." if sheet == "Agency"
                  else "Add a Trips worksheet to use more than one route.")

    if len(book["Agency"]) > 1:
        required("Agency", 2, 1, "an agency ID", identifier=True)
        required("Agency", 2, 2, "an agency name")
        url = required("Agency", 2, 3, "an agency URL")
        if url and not _url_is_valid(url):
            issue("Agency", 2, 3, "url", "Enter an absolute HTTP or HTTPS URL.")
        zone = required("Agency", 2, 4, "an agency timezone")
        if zone and (message := _timezone_issue(zone)):
            issue("Agency", 2, 4, "timezone", message)

    routes = set()
    for r in range(2, len(book["Routes"]) + 1 if has_trips else min(len(book["Routes"]), 2) + 1):
        route_id = required("Routes", r, 1, "a route ID", identifier=True)
        if route_id in routes:
            issue("Routes", r, 1, "duplicate_route", f"Route ID {route_id!r} is already defined.")
        elif route_id:
            routes.add(route_id)
        required("Routes", r, 2, "a route short name")
        route_type = required("Routes", r, 3, "a route type")
        if route_type and route_type != "3":
            issue("Routes", r, 3, "route_type", "This template supports only GTFS route type 3 (bus).", "3")

    stops = {}
    stops_by_name = {}
    stop_ids_valid = True
    for r in range(2, len(book["Stops"]) + 1):
        stop_id = required("Stops", r, 1, "a stop ID", identifier=True)
        name = required("Stops", r, 2, "a stop name")
        if not stop_id or stop_id in stops:
            stop_ids_valid = False
            if stop_id:
                issue("Stops", r, 1, "duplicate_stop", f"Stop ID {stop_id!r} is already defined.")
        else:
            stops[stop_id] = name
            if name:
                stops_by_name.setdefault(name, []).append(stop_id)
        for c, bound, label in ((3, 90, "latitude"), (4, 180, "longitude")):
            value = required("Stops", r, c, label)
            if value and (not _NUMBER.fullmatch(value) or not -bound <= Decimal(value) <= bound):
                issue("Stops", r, c, "coordinate", f"Enter a {label} between {-bound} and {bound}.")

    service_id = ""  # Without Trips, every row must use this service.
    services = set()
    calendars = {}  # service_id -> (row, parsed Calendar row or None)

    def service(sheet, r):
        nonlocal service_id
        current_id = required(sheet, r, 1, "a service ID", identifier=True)
        if current_id:
            services.add(current_id)
        if has_trips:
            return current_id
        if r == 2 and not service_id:
            service_id = current_id
        elif service_id and current_id and current_id != service_id:
            issue(sheet, r, 1, "service_id", "Use the same service ID for every date, or add a Trips worksheet "
                  "to use several services.", service_id)
        return current_id

    for r in range(2, len(book.get("Calendar", ())) + 1):
        current_id = service("Calendar", r)
        for c, day in enumerate(_HEADERS["Calendar"][1:8], 2):
            value = required("Calendar", r, c, f"1 or 0 for {day}")
            if value and value not in ("0", "1"):
                issue("Calendar", r, c, "weekday", f"Enter 1 if the service runs on {day}, otherwise 0.")
        limits = []
        for c, label in ((9, "a start date"), (10, "an end date")):
            value = required("Calendar", r, c, label)
            limits.append(_parse_date(value))
            if value and limits[-1] is None:
                issue("Calendar", r, c, "date", "Enter a real calendar date as YYYYMMDD.")
        if None not in limits and limits[1] < limits[0]:
            issue("Calendar", r, 10, "date_range", "The end date is earlier than the start date.")
        if current_id in calendars:
            issue("Calendar", r, 1, "duplicate_service", f"Service ID {current_id!r} already has a row in Calendar.")
        elif current_id:
            calendars[current_id] = r, _calendar_dates(book["Calendar"][r - 1])

    dates = set()
    has_types = _value(book["Service dates"][0], 3) == _EXCEPTION_TYPE
    running = {sid: _day_count(calendar) for sid, (_, calendar) in calendars.items() if calendar}
    for r in range(2, len(book["Service dates"]) + 1):
        current_id = service("Service dates", r)
        value = required("Service dates", r, 2, "a service date")
        service_date = _parse_date(value)
        exception = required("Service dates", r, 3, "1 (added) or 2 (removed)") if has_types else "1"
        if exception and exception not in ("1", "2"):
            issue("Service dates", r, 3, "exception_type", "Enter 1 to add this date or 2 to remove it.")
        elif exception == "2" and current_id and current_id not in calendars:
            issue("Service dates", r, 3, "removed_date",
                  f"Service {current_id!r} has no row in Calendar to remove this date from.")
        if service_date is None or exception not in ("1", "2"):
            running.pop(current_id, None)  # The number of service days is not known yet.
        if not value:
            continue
        if service_date is None:
            issue("Service dates", r, 2, "date", "Enter a real calendar date as YYYYMMDD.")
        elif current_id and (current_id, value) in dates:
            issue("Service dates", r, 2, "duplicate_date", f"This date is already listed for service {current_id!r}.")
        else:
            if current_id in running:
                runs = _runs(calendars[current_id][1], service_date)
                running[current_id] += (exception != "2" and not runs) - (exception == "2" and runs)
            dates.add((current_id, value))
    for sid, count in running.items():
        if count == 0:
            issue("Calendar", calendars[sid][0], 1, "no_service_days",
                  f"Service {sid!r} never runs. Check its weekdays, dates and removed dates.")

    times = book["Times"]
    used = set()
    times_ids_valid = True
    for r in range(2, len(times) + 1):
        stop_id = required("Times", r, 1, "a stop ID", identifier=True)
        name = required("Times", r, 2, "a stop name")
        if not stop_id:
            times_ids_valid = False
        elif stop_id not in stops:
            times_ids_valid = False
            matches = stops_by_name.get(name, [])
            issue("Times", r, 1, "unknown_stop", f"Stop ID {stop_id!r} is not in Stops.",
                  matches[0] if len(matches) == 1 else None)
        elif stop_id in used and not has_trips:
            times_ids_valid = False
            issue("Times", r, 1, "duplicate_stop", f"Stop ID {stop_id!r} already has a row in Times. "
                  "Add a Trips worksheet to visit a stop more than once.")
        else:
            used.add(stop_id)
            if name and stops[stop_id] and name != stops[stop_id]:
                issue("Times", r, 2, "stop_name", f"Use the name from Stops for ID {stop_id!r}.", stops[stop_id])
    if stop_ids_valid and times_ids_valid and used != stops.keys():
        missing = sorted(stops.keys() - used)
        preview = ", ".join(repr(stop_id) for stop_id in missing[:3])
        suffix = " …" if len(missing) > 3 else ""
        issue("Times", len(times) + 1, 1, "missing_stop", f"Add missing stops to Times: {preview}{suffix}.")

    for c in range(3, len(times[0]) + 1):
        previous = None
        previous_row = 0
        served = 0
        complete = True
        for r in range(2, len(times) + 1):
            text = required("Times", r, c, "a trip time")
            if not text:
                complete = False
                continue
            if text == _SKIP:
                continue
            served += 1
            current = _time_seconds(text)
            if current is None:
                issue("Times", r, c, "time", "Use H:MM or HH:MM:SS; after midnight use 24:00 or later. "
                      "Enter - if the trip skips this stop.", _SKIP if text.strip() in _DASHES | {_SKIP} else None)
            elif previous is not None and current < previous:
                later = (_value(row, c) for row in times[r:])
                following = _time_seconds(next((value for value in later if value != _SKIP), ""))
                suggestion = None
                if following is not None and following >= previous:
                    midpoint = (previous + following) // 2
                    suggestion = _gtfs_time(midpoint)
                    if text.count(":") == 1 and midpoint % 60 == 0:
                        suggestion = suggestion[:5]
                issue("Times", r, c, "chronology",
                      f"Time is earlier than {get_column_letter(c)}{previous_row} in this trip. "
                      "For the next day, use 24:00 or later.", suggestion)
            else:
                previous, previous_row = current, r
        if complete and served < 2 and len(times) > 2:
            issue("Times", 1, c, "trip_stops", f"{times[0][c - 1]} must serve at least two stops.")

    if has_trips:
        trip_names = times[0][2:]
        assigned = set()
        for r in range(2, len(book["Trips"]) + 1):
            trip = required("Trips", r, 1, "a trip from the Times header", identifier=True)
            if trip and trip not in trip_names:
                issue("Trips", r, 1, "unknown_trip", f"{trip!r} is not a trip column in Times.")
            elif trip in assigned:
                issue("Trips", r, 1, "duplicate_trip", f"{trip} already has a row in Trips.")
            elif trip:
                assigned.add(trip)
            for c, known, label, code, source in (
                (2, routes, "route", "unknown_route", "Routes"),
                (3, services, "service", "unknown_service", "Calendar or Service dates" if has_calendar else "Service dates"),
            ):
                value = required("Trips", r, c, f"a {label} ID", identifier=True)
                if value and value not in known:
                    issue("Trips", r, c, code, f"{label.capitalize()} ID {value!r} is not in {source}.",
                          next(iter(known)) if len(known) == 1 else None)
        missing = [trip for trip in trip_names if trip not in assigned]
        if missing:
            suffix = " …" if len(missing) > 3 else ""
            issue("Trips", max(len(book["Trips"]), 1) + 1, 1, "missing_trip",
                  f"Add missing trips to Trips: {', '.join(missing[:3])}{suffix}.")
    return errors


def plausibility_warnings(book: dict[str, list[list[str]]]) -> list[dict[str, str]]:
    """Return warnings about valid but unlikely data; they never block export.

    Each warning has the keys sheet, cell, code and message. Malformed sheets, rows
    and cells are skipped here because ``validate`` already reports them.
    """
    warnings = []

    def warn(sheet, row, col, code, message):
        warnings.append(dict(sheet=sheet, cell=f"{get_column_letter(col)}{row}", code=code, message=message))

    def sheet_rows(sheet):
        rows = book.get(sheet) if isinstance(book, dict) else None
        return rows[:_MAX_ROWS] if isinstance(rows, list) else []

    def text(row, col):
        value = _value(row, col) if isinstance(row, list) else ""
        return value if isinstance(value, str) else ""

    for r, row in enumerate(sheet_rows("Stops")[1:], 2):
        coordinates = text(row, 3), text(row, 4)
        if all(_NUMBER.fullmatch(value) and Decimal(value) == 0 for value in coordinates):
            for c, label in ((3, "latitude"), (4, "longitude")):
                warn("Stops", r, c, "zero_coordinates",
                     f"Stop {label} is 0; confirm this is not a placeholder (0,0 is in the Gulf of Guinea).")

    agency = sheet_rows("Agency")
    try:
        zone = ZoneInfo(text(agency[1], 4))
        today = datetime.now(zone).date()
    except (IndexError, ValueError, ZoneInfoNotFoundError):
        today = date.today()  # Invalid agency is reported separately by validate().
    calendars = {}
    first_use = {}  # service_id -> first defining cell
    for r, row in enumerate(sheet_rows("Calendar")[1:], 2):
        if not isinstance(row, list) or not all(isinstance(value, str) for value in row):
            continue
        calendar = _calendar_dates(row)
        if text(row, 1):
            first_use.setdefault(text(row, 1), ("Calendar", r))
            if calendar:
                calendars.setdefault(text(row, 1), calendar)
        end = _parse_date(text(row, 10))
        if end and end < today:
            warn("Calendar", r, 10, "past_date", f"The calendar ended on {text(row, 10)}, which is in the past.")

    service_dates = sheet_rows("Service dates")
    has_types = bool(service_dates) and text(service_dates[0], 3) == _EXCEPTION_TYPE
    for r, row in enumerate(service_dates[1:], 2):
        sid, value = text(row, 1), text(row, 2)
        if sid:
            first_use.setdefault(sid, ("Service dates", r))
        service_date = _parse_date(value)
        if service_date is None:
            continue
        exception = text(row, 3) if has_types else "1"
        if service_date < today and exception != "2":
            warn("Service dates", r, 2, "past_date", f"Service date {value} is in the past.")
        if sid in calendars and exception in ("1", "2"):
            runs = _runs(calendars[sid], service_date)
            if runs == (exception == "1"):
                warn("Service dates", r, 2, "redundant_date",
                     f"Service {sid!r} already runs on {value}, so adding it has no effect." if runs else
                     f"Service {sid!r} does not run on {value}, so removing it has no effect.")

    trips = sheet_rows("Trips")
    if len(trips) > 1:
        used_routes = {text(row, 2) for row in trips[1:]}
        used_services = {text(row, 3) for row in trips[1:]}
        for r, row in enumerate(sheet_rows("Routes")[1:], 2):
            if text(row, 1) and text(row, 1) not in used_routes:
                warn("Routes", r, 1, "unused_route", f"No trip uses route {text(row, 1)!r}.")
        for sid, (sheet, r) in first_use.items():
            if sid not in used_services:
                warn(sheet, r, 1, "unused_service", f"No trip uses service {sid!r}.")

    times = sheet_rows("Times")
    header = times[0][:_MAX_COLUMNS] if times and isinstance(times[0], list) else []
    for c in range(3, len(header) + 1):
        # Compare clock values: 9:00, 09:00 and 09:00:00 are the same time.
        cells = [text(row, c) for row in times[1:]]
        clocks = [_time_seconds(value) for value in cells if value != _SKIP]
        if len(clocks) > 1 and clocks[0] is not None and len(set(clocks)) == 1:
            warn("Times", 1, c, "identical_times",
                 f"Every stop in {text(header, c) or 'this trip'} has the same time ({_gtfs_time(clocks[0])}); "
                 "a trip normally visits stops at different times.")
        previous = ""
        for r, (row, value) in enumerate(zip(times[1:], cells), 2):
            if _time_seconds(value) is None:
                if value != _SKIP:
                    previous = ""  # Unknown whether the trip stops here.
                continue
            if trips and previous and text(row, 1) == previous:
                warn("Times", r, c, "repeated_stop",
                     f"{text(header, c) or 'This trip'} visits stop {previous!r} twice in a row.")
            previous = text(row, 1)
    if len(header) > 2:
        for r, row in enumerate(times[1:], 2):
            if all(text(row, c) == _SKIP for c in range(3, len(header) + 1)):
                warn("Times", r, 1, "unserved_row", f"Every trip skips stop {text(row, 1)!r} in this row.")
    return warnings


def _csv_bytes(rows) -> bytes:
    stream = StringIO(newline="")
    csv.writer(stream, lineterminator="\n").writerows(rows)
    return stream.getvalue().encode("utf-8")


def build_zip(book: dict[str, list[list[str]]]) -> bytes:
    """Generate the root GTFS files; reject the workbook if any check fails."""
    errors = validate(book)
    if errors:
        first = errors[0]
        raise ValueError(f"{first['sheet']}!{first['cell']}: {first['message']} ({len(errors)} error(s))")

    agency = book["Agency"][1]
    calendar, service_dates = book.get("Calendar"), book["Service dates"]
    times = book["Times"]
    trips = [(c, f"trip_{c - 1:02d}") for c in range(2, len(times[0]))]
    if "Trips" in book:
        assigned = {row[0]: (row[1], row[2]) for row in book["Trips"][1:]}
    else:
        only = book["Routes"][1][0], (calendar or service_dates)[1][0]
        assigned = dict.fromkeys(times[0][2:], only)

    def stop_times():
        yield ("trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence")
        for c, trip_id in trips:
            for seq, row in enumerate((row for row in times[1:] if row[c] != _SKIP), 1):
                clock = _gtfs_time(_time_seconds(row[c]))
                yield (trip_id, clock, clock, row[0], seq)

    files = {
        "agency.txt": book["Agency"],
        "stops.txt": book["Stops"],
        "routes.txt": [("route_id", "agency_id", "route_short_name", "route_type"),
                       *((route_id, agency[0], short_name, route_type)
                         for route_id, short_name, route_type in book["Routes"][1:])],
        "calendar.txt": calendar or [],
        "calendar_dates.txt": [("service_id", "date", "exception_type"),
                               *((row[0], row[1], _value(row, 3) or "1") for row in service_dates[1:])],
        "trips.txt": [("route_id", "service_id", "trip_id"),
                      *((*assigned[times[0][c]], trip_id) for c, trip_id in trips)],
        "stop_times.txt": stop_times(),
    }
    # A feed needs calendar.txt, calendar_dates.txt or both; leave out the unused one.
    if not calendar:
        del files["calendar.txt"]
    if len(service_dates) < 2:
        del files["calendar_dates.txt"]
    out = BytesIO()
    with ZipFile(out, "w") as archive:
        for filename, rows in files.items():
            entry = ZipInfo(filename, date_time=(1980, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            entry.compress_type = ZIP_STORED
            archive.writestr(entry, _csv_bytes(rows))
    return out.getvalue()
