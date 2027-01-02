"""Parse and validate the TransitLens workbook, then export a local GTFS feed."""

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
}
_IDS = {"Agency": {1}, "Stops": {1}, "Routes": {1}, "Service dates": {1}, "Times": {1}}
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
    if row > 1 and sheet == "Service dates" and col == 2:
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
            if workbook.sheetnames != list(_HEADERS) or len(workbook.worksheets) != len(_HEADERS):
                raise ValueError("Expected five worksheets in order: Agency, Stops, Routes, Service dates, Times.")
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

    for sheet, minimum, maximum in (("Agency", 1, 1), ("Routes", 1, 1), ("Stops", 2, None),
                                    ("Service dates", 1, None), ("Times", 2, None)):
        count = len(book[sheet]) - 1
        if count < minimum:
            issue(sheet, count + 2, 1, "row_count", f"Enter at least {minimum} data row(s).")
        if maximum is not None and count > maximum:
            issue(sheet, maximum + 2, 1, "row_count", "This template allows only one data row here.")

    if len(book["Agency"]) > 1:
        required("Agency", 2, 1, "an agency ID", identifier=True)
        required("Agency", 2, 2, "an agency name")
        url = required("Agency", 2, 3, "an agency URL")
        if url and not _url_is_valid(url):
            issue("Agency", 2, 3, "url", "Enter an absolute HTTP or HTTPS URL.")
        zone = required("Agency", 2, 4, "an agency timezone")
        if zone and (message := _timezone_issue(zone)):
            issue("Agency", 2, 4, "timezone", message)

    if len(book["Routes"]) > 1:
        required("Routes", 2, 1, "a route ID", identifier=True)
        required("Routes", 2, 2, "a route short name")
        route_type = required("Routes", 2, 3, "a route type")
        if route_type and route_type != "3":
            issue("Routes", 2, 3, "route_type", "This template supports only GTFS route type 3 (bus).", "3")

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

    service_id = ""
    dates = set()
    for r in range(2, len(book["Service dates"]) + 1):
        current_id = required("Service dates", r, 1, "a service ID", identifier=True)
        if r == 2:
            service_id = current_id
        elif service_id and current_id and current_id != service_id:
            issue("Service dates", r, 1, "service_id", "Use the same service ID for every date.", service_id)
        value = required("Service dates", r, 2, "a service date")
        if value:
            try:
                if not re.fullmatch(r"[0-9]{8}", value):
                    raise ValueError
                date(int(value[:4]), int(value[4:6]), int(value[6:]))
            except ValueError:
                issue("Service dates", r, 2, "date", "Enter a real calendar date as YYYYMMDD.")
            else:
                if current_id and (current_id, value) in dates:
                    issue("Service dates", r, 2, "duplicate_date", f"This date is already listed for service {current_id!r}.")
                dates.add((current_id, value))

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
        elif stop_id in used:
            times_ids_valid = False
            issue("Times", r, 1, "duplicate_stop", f"Stop ID {stop_id!r} already has a row in Times.")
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
        for r in range(2, len(times) + 1):
            text = required("Times", r, c, "a trip time")
            if not text:
                continue
            current = _time_seconds(text)
            if current is None:
                issue("Times", r, c, "time", "Use H:MM or HH:MM:SS; after midnight use 24:00 or later.")
            elif previous is not None and current < previous:
                following = _time_seconds(_value(times[r], c)) if r < len(times) else None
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

    today = date.today()
    for r, row in enumerate(sheet_rows("Service dates")[1:], 2):
        value = text(row, 2)
        if not re.fullmatch(r"[0-9]{8}", value):
            continue
        try:
            service_date = date(int(value[:4]), int(value[4:6]), int(value[6:]))
        except ValueError:
            continue
        if service_date < today:
            warn("Service dates", r, 2, "past_date", f"Service date {value} is in the past.")

    times = sheet_rows("Times")
    header = times[0][:_MAX_COLUMNS] if times and isinstance(times[0], list) else []
    for c in range(3, len(header) + 1):
        # Compare clock values: 9:00, 09:00 and 09:00:00 are the same time.
        clocks = [_time_seconds(text(row, c)) for row in times[1:]]
        if len(clocks) > 1 and clocks[0] is not None and len(set(clocks)) == 1:
            warn("Times", 1, c, "identical_times",
                 f"Every stop in {text(header, c) or 'this trip'} has the same time ({_gtfs_time(clocks[0])}); "
                 "a trip normally visits stops at different times.")
    return warnings


def _csv_bytes(rows) -> bytes:
    stream = StringIO(newline="")
    csv.writer(stream, lineterminator="\n").writerows(rows)
    return stream.getvalue().encode("utf-8")


def build_zip(book: dict[str, list[list[str]]]) -> bytes:
    """Generate the six root GTFS files; reject the workbook if any check fails."""
    errors = validate(book)
    if errors:
        first = errors[0]
        raise ValueError(f"{first['sheet']}!{first['cell']}: {first['message']} ({len(errors)} error(s))")

    agency = book["Agency"][1]
    route_id, short_name, route_type = book["Routes"][1]
    service_id = book["Service dates"][1][0]
    times = book["Times"]
    trips = [(c, f"trip_{c - 1:02d}") for c in range(2, len(times[0]))]

    def stop_times():
        yield ("trip_id", "arrival_time", "departure_time", "stop_id", "stop_sequence")
        for c, trip_id in trips:
            for seq, row in enumerate(times[1:], 1):
                clock = _gtfs_time(_time_seconds(row[c]))
                yield (trip_id, clock, clock, row[0], seq)

    files = {
        "agency.txt": book["Agency"],
        "stops.txt": book["Stops"],
        "routes.txt": [("route_id", "agency_id", "route_short_name", "route_type"),
                       (route_id, agency[0], short_name, route_type)],
        "calendar_dates.txt": [("service_id", "date", "exception_type"),
                               *((sid, day, 1) for sid, day in book["Service dates"][1:])],
        "trips.txt": [("route_id", "service_id", "trip_id"),
                      *((route_id, service_id, trip_id) for _, trip_id in trips)],
        "stop_times.txt": stop_times(),
    }
    out = BytesIO()
    with ZipFile(out, "w") as archive:
        for filename, rows in files.items():
            entry = ZipInfo(filename, date_time=(1980, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            entry.compress_type = ZIP_STORED
            archive.writestr(entry, _csv_bytes(rows))
    return out.getvalue()
