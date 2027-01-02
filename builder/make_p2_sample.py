"""Generate the synthetic P2 Network.xlsx workbook without requiring the P2 engine."""

import re
from datetime import date, datetime
from io import BytesIO
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

OUT = Path(__file__).resolve().parent / "Network.xlsx"
SHEET_NAMES = ["Agency", "Stops", "Routes", "Service dates", "Times", "Trips", "Calendar"]
HEADERS = {
    "Agency": ["agency_id", "agency_name", "agency_url", "agency_timezone"],
    "Stops": ["stop_id", "stop_name", "stop_lat", "stop_lon"],
    "Routes": ["route_id", "route_short_name", "route_type"],
    "Service dates": ["service_id", "date", "exception_type"],
    "Times": ["Stop ID", "Stop", "Trip 01", "Trip 02", "Trip 03", "Trip 04"],
    "Trips": ["Trip", "route_id", "service_id"],
    "Calendar": [
        "service_id", "monday", "tuesday", "wednesday", "thursday", "friday",
        "saturday", "sunday", "start_date", "end_date",
    ],
}


def workbook_rows():
    """Return only invented data; no real agency, stop, or timetable data is used."""
    return {
        "Agency": [
            ["AG01", "TransitLens Synthetic Network", "https://example.org/transitlens", "Europe/Warsaw"],
        ],
        "Stops": [
            ["001", "Alpha", "52.1000", "21.1000"],
            ["002", "Beta", "52.1100", "21.1100"],
            ["003", "Central", "52.1200", "21.1200"],
            ["004", "Delta", "52.1300", "21.1300"],
            ["005", "Echo", "52.1400", "21.1400"],
            ["006", "Foxtrot", "52.1500", "21.1500"],
        ],
        "Routes": [
            ["R07", "07", "3"],
            ["R22", "22", "3"],
        ],
        "Service dates": [
            ["WKD", date(2027, 1, 6), "2"],
            ["WKD", "20270109", "1"],
            ["SAT", "20270109", "1"],
        ],
        "Times": [
            ["001", "Alpha", "08:00", "09:00", "23:50", "-"],
            ["002", "Beta", "08:10", "-", "24:02", "10:00"],
            ["003", "Central", "08:20", "09:20", "24:10", "10:10"],
            ["004", "Delta", "-", "09:30", "24:18", "-"],
            ["002", "Beta", "08:30", "09:40", "-", "10:20"],
            ["001", "Alpha", "08:40", "-", "24:26", "10:30"],
            ["005", "Echo", "-", "-", "-", "-"],
            ["006", "Foxtrot", "-", "-", "24:34", "10:40"],
        ],
        # Deliberately not in Times column order: mapping must use the Trip value.
        "Trips": [
            ["Trip 03", "R07", "WKD"],
            ["Trip 01", "R07", "WKD"],
            ["Trip 04", "R22", "SAT"],
            ["Trip 02", "R22", "WKD"],
        ],
        "Calendar": [
            ["WKD", "1", "1", "1", "1", "1", "0", "0", date(2027, 1, 4), date(2027, 1, 31)],
            ["SAT", "0", "0", "0", "0", "0", "1", "0", "20270104", "20270131"],
        ],
    }


def make_workbook():
    rows = workbook_rows()
    workbook = Workbook()
    workbook.remove(workbook.active)
    workbook.properties.creator = "TransitLens"
    workbook.properties.lastModifiedBy = "TransitLens"
    workbook.properties.created = datetime(2027, 1, 1)
    workbook.properties.modified = datetime(2027, 1, 1)

    for name in SHEET_NAMES:
        sheet = workbook.create_sheet(name)
        sheet.append(HEADERS[name])
        for row in rows[name]:
            sheet.append(row)
        sheet.freeze_panes = "A2"
        sheet.row_dimensions[1].height = 23
        for cell in sheet[1]:
            cell.fill = PatternFill("solid", fgColor="17365D")
            cell.font = Font(bold=True, color="FFFFFF")
            cell.alignment = Alignment(vertical="center")
        for column in sheet.columns:
            letter = get_column_letter(column[0].column)
            sheet.column_dimensions[letter].width = max(
                14, min(42, max(len(str(cell.value or "")) for cell in column) + 4)
            )
            for cell in column[1:]:
                if isinstance(cell.value, date):
                    cell.number_format = "yyyymmdd"
    return workbook


def serialized_workbook(workbook):
    """Save with stable timestamps; bytes still depend on the zlib build and on lxml."""
    raw = BytesIO()
    workbook.save(raw)
    output = BytesIO()
    with ZipFile(BytesIO(raw.getvalue())) as source, ZipFile(output, "w") as target:
        for name in source.namelist():
            payload = source.read(name)
            if name == "docProps/core.xml":
                text = payload.decode("utf-8")
                text = re.sub(
                    r"(<dcterms:modified\b[^>]*>)[^<]+(</dcterms:modified>)",
                    r"\g<1>2027-01-01T00:00:00Z\2",
                    text,
                )
                payload = text.encode("utf-8")
            info = ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            info.compress_type = ZIP_DEFLATED
            target.writestr(info, payload)
    return output.getvalue()


def check_sample(data):
    workbook = load_workbook(BytesIO(data), read_only=True, data_only=False)
    try:
        assert workbook.sheetnames == SHEET_NAMES, workbook.sheetnames
        for name in SHEET_NAMES:
            sheet = workbook[name]
            rows = list(sheet.iter_rows(values_only=True))
            assert list(rows[0]) == HEADERS[name], (name, rows[0])
            for row in rows:
                for cell in row:
                    assert not (isinstance(cell, str) and cell.startswith("=")), (name, cell)
        times = list(workbook["Times"].iter_rows(values_only=True))
        trip_headers = list(times[0][2:])
        mapped_trips = [row[0] for row in workbook["Trips"].iter_rows(min_row=2, values_only=True)]
        assert len(mapped_trips) == len(trip_headers)
        assert set(mapped_trips) == set(trip_headers)
        assert all(value not in (None, "") for row in times[1:] for value in row[2:])
    finally:
        workbook.close()


def main():
    workbook = make_workbook()
    try:
        data = serialized_workbook(workbook)
    finally:
        workbook.close()
    check_sample(data)
    OUT.write_bytes(data)
    print(f"Created {OUT} ({len(data)} bytes)")


if __name__ == "__main__":
    main()
