from datetime import time
from io import BytesIO
from pathlib import Path
import importlib.util
import json
import sys
from zipfile import ZipFile
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

OUT = Path(__file__).resolve().parent

def make(name, stops, times, demo=False):
    wb = Workbook()
    wb.remove(wb.active)
    sheets = [
        ('Agency', [('agency_id','agency_name','agency_url','agency_timezone'), ('PL01','TransitLens Sample Transit','https://example.com','Europe/Warsaw')]),
        ('Stops', [('stop_id','stop_name','stop_lat','stop_lon'), *stops]),
        ('Routes', [('route_id','route_short_name','route_type'), ('07','07',3)]),
        ('Service dates', [('service_id','date'), ('20270108','20270108'), ('20270108','20270109')]),
        ('Times', [('Stop ID','Stop', *(f'Trip {i+1:02d}' for i in range(len(times[0])))), *((('999' if demo and i == 2 else stop[0]), stop[1], *trip_times) for i, (stop, trip_times) in enumerate(zip(stops,times)))])]
    for title, rows in sheets:
        ws = wb.create_sheet(title)
        for row in rows:
            ws.append(row)
        ws.freeze_panes = 'A2'
        ws.row_dimensions[1].height = 23
        for cell in ws[1]:
            cell.fill = PatternFill('solid', fgColor='17365D')
            cell.font = Font(bold=True, color='FFFFFF')
            cell.alignment = Alignment(vertical='center')
        for col in ws.columns:
            ws.column_dimensions[get_column_letter(col[0].column)].width = max(14, max(len(str(c.value)) for c in col) + 4)
            for cell in col[1:]:
                if isinstance(cell.value, time):
                    cell.number_format = 'hh:mm'
    path = OUT / name
    wb.save(path)
    return path

def main():
    demo = make('Demo.xlsx', [('001','West',52.230,21.002),('002','Central',52.232,21.011),('003','Museum',52.235,21.020)], [(time(8,0),time(8,30)), (time(8,12),time(8,27)), (time(8,24),time(8,54))], demo=True)
    example = make('Example.xlsx', [('001','Dworzec Centralny',52.229,21.003),('002','Plac Zawiszy',52.222,20.989),('003','Rondo Daszy\u0144skiego',52.230,20.983),('004','Muzeum Powstania Warszawskiego',52.233,20.982)], [(time(7,10),time(16,5),'23:50'),(time(7,18),time(16,13),'24:02'),(time(7,26),time(16,21),'24:10'),(time(7,34),time(16,29),'24:18')])
    for file in (demo, example):
        print(f'Created {file} ({file.stat().st_size} bytes)', flush=True)
    if len(sys.argv) < 2:
        return
    engine_path = Path(sys.argv[1]).resolve()
    sys.path.insert(0, str(engine_path.parent.parent))
    sys.path.insert(0, str(engine_path.parent))
    spec = importlib.util.spec_from_file_location('builder.engine', engine_path)
    engine = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = engine
    spec.loader.exec_module(engine)
    for file in (demo, example):
        book = engine.parse_xlsx(file.read_bytes())
        issues = engine.validate(book)
        print(f'{file.name}: {len(issues)} validation issue(s) ' + json.dumps(issues, ensure_ascii=True), flush=True)
        if file == demo:
            assert len(issues) == 2 and {(x['sheet'], x['cell']) for x in issues} == {('Times','D3'),('Times','A4')}, issues
            try:
                engine.build_zip(book)
            except ValueError:
                print('Demo.xlsx: invalid export rejected', flush=True)
            else:
                raise AssertionError('Invalid demo exported')
            wb = load_workbook(file)
            wb['Times']['D3'] = time(8,42)
            wb['Times']['A4'] = '003'
            corrected = BytesIO()
            wb.save(corrected)
            book = engine.parse_xlsx(corrected.getvalue())
            assert not engine.validate(book)
            print('Demo.xlsx: correcting D3 and A4 in memory clears both issues', flush=True)
        else:
            assert not issues, issues
            wb = load_workbook(file)
            assert all(wb['Times'][f'E{i}'].data_type == 's' for i in range(3,6))
        with ZipFile(BytesIO(engine.build_zip(book))) as archive:
            names = archive.namelist()
            assert set(names) == {f'{s}.txt' for s in ('agency','stops','routes','calendar_dates','trips','stop_times')} and len(names) == 6, names
            assert '001' in archive.read('stops.txt').decode('utf-8-sig')
            if file == example:
                assert '24:18:00' in archive.read('stop_times.txt').decode('utf-8-sig')
            print(f'{file.name}: GTFS ZIP verified: ' + ', '.join(sorted(names)), flush=True)

if __name__ == '__main__':
    main()
