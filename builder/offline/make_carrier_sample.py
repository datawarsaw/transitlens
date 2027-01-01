"""Write a synthetic Polish carrier workbook (standard library only): python make_carrier_sample.py polish.xlsx

Expected after detect + build: 2 routes, 2 services, 3 trips labelled 101/102/N1 -> Trip 01/02/03, no manual changes.
"""
import sys
from xml.sax.saxutils import escape, quoteattr
from zipfile import ZIP_DEFLATED, ZipFile

# Style indexes: 0 General, 1 zero-padded 000, 2 dd.mm.yyyy, 3 h:mm (built-in), 4 [h]:mm
P, D, T, H = 1, 2, 3, 4
SHEETS = {
    "Uwagi": [["Dane syntetyczne <b>test</b>"], [], ["Dlugi opis: " + "x" * 1500]],
    "Rozkład jazdy": [
        ["Rozkład jazdy 2027"], [],
        ["Lp.", "Nazwa przystanku", "Kod przystanku", "km", "101", "102", "N1"],
        [1, "Dworzec", (1, P), 0, (8 / 24, T), "9.00", (1430 / 1440, T)],
        [2, "Rynek", (2, P), 1.5, (490 / 1440, T), "–", (1450 / 1440, H)],
        [3, "Zażółć", (3, P), 3.2, (500 / 1440, T), "9.20", (1460 / 1440, H)],
        [], ["", "* Kursuje w dni robocze"]],
    "Przystanki": [
        ["Przewoźnik testowy"],
        ["Długość geogr.", "Szerokość geogr.", "Nazwa", "ID przystanku", "Uwagi"],
        ["21,003", 52.229, "Dworzec", (1, P), "wiata"],
        [20.989, 52.222, "Rynek", (2, P)],
        [20.983, 52.23, "Zażółć", (3, P)]],
    "Linie": [["Rodzaj transportu", "Nr linii", "ID linii"], ["Autobus", "07", "R07"], ["autobus", "22", "R22"]],
    "Przewoźnik": [["Strona WWW", "Strefa czasowa", "Nazwa przewoźnika", "ID przewoźnika"],
                   ["https://example.com", "Europe/Warsaw", "Testowy PKS", "PL01"]],
    "Daty kursowania": [["Data", "ID kursowania", "Typ wyjątku"], [(46393, D), "ROB", "nie kursuje"],
                        ["09.01.2027", "SOB", "dodany"]],
    "Kursy": [["Nr kursu", "ID kursowania", "Linia"], ["N1", "SOB", "R22"], [102, "ROB", "R07"], [101, "ROB", "R07"]],
    "Kalendarz": [["ID kursowania", "Od", "Do", "Pn", "Wt", "Śr", "Czw", "Pt", "Sob", "Nd"],
                  ["ROB", (46391, D), "31.01.2027", "X", "X", "X", "X", "X"],
                  ["SOB", (46391, D), "2027-01-31", 0, 0, 0, 0, 0, 1, 0]],
}
NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG = "http://schemas.openxmlformats.org/package/2006/"
HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'


def cell(ref, value):
    value, style = value if isinstance(value, tuple) else (value, 0)
    if isinstance(value, str):
        return f'<c r="{ref}" t="inlineStr"><is><t xml:space="preserve">{escape(value)}</t></is></c>' if value else ""
    return f'<c r="{ref}" s="{style}"><v>{value!r}</v></c>'


def sheet(rows):
    body = "".join(f'<row r="{r}">' + "".join(cell(chr(65 + c) + str(r), v) for c, v in enumerate(row)) + "</row>"
                   for r, row in enumerate(rows, 1))
    return f"{HEAD}<worksheet {NS}><sheetData>{body}</sheetData></worksheet>"


def write(path):
    ids = range(1, len(SHEETS) + 1)
    main = "application/vnd.openxmlformats-officedocument.spreadsheetml."
    parts = {
        "[Content_Types].xml": f'{HEAD}<Types xmlns="{PKG}content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        f'<Override PartName="/xl/workbook.xml" ContentType="{main}sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="{main}styles+xml"/>'
        + "".join(f'<Override PartName="/xl/worksheets/sheet{i}.xml" ContentType="{main}worksheet+xml"/>' for i in ids) + "</Types>",
        "_rels/.rels": f'{HEAD}<Relationships xmlns="{PKG}relationships"><Relationship Id="rId1" Type="{REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        "xl/workbook.xml": f'{HEAD}<workbook {NS} xmlns:r="{REL}"><sheets>'
        + "".join(f'<sheet name={quoteattr(n)} sheetId="{i}" r:id="rId{i}"/>' for i, n in zip(ids, SHEETS)) + "</sheets></workbook>",
        "xl/_rels/workbook.xml.rels": f'{HEAD}<Relationships xmlns="{PKG}relationships">'
        + "".join(f'<Relationship Id="rId{i}" Type="{REL}/worksheet" Target="worksheets/sheet{i}.xml"/>' for i in ids)
        + f'<Relationship Id="rId99" Type="{REL}/styles" Target="styles.xml"/></Relationships>',
        "xl/styles.xml": f'{HEAD}<styleSheet {NS}><numFmts count="3"><numFmt numFmtId="164" formatCode="000"/><numFmt numFmtId="165" formatCode="dd\\.mm\\.yyyy"/>'
        '<numFmt numFmtId="166" formatCode="[h]:mm"/></numFmts><fonts count="1"><font/></fonts><fills count="1"><fill/></fills><borders count="1"><border/></borders>'
        '<cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="5">' + "".join(f'<xf numFmtId="{n}"/>' for n in (0, 164, 165, 20, 166)) + "</cellXfs></styleSheet>",
    }
    parts.update({f"xl/worksheets/sheet{i}.xml": sheet(rows) for i, rows in zip(ids, SHEETS.values())})
    with ZipFile(path, "w", ZIP_DEFLATED) as out:
        for name, text in parts.items():
            out.writestr(name, text)


if __name__ == "__main__":
    write(sys.argv[1] if len(sys.argv) > 1 else "polish.xlsx")
