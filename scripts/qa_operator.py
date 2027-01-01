"""Synthetic operator trial. No uploads. Requires the pinned validator and Java."""
import csv
import json
import sys
import time
from pathlib import Path
from zipfile import ZipFile
from qa_builder import BUILDER, VALIDATOR_SHA256, sha256, validate
from qa_network import cli

sys.path.insert(0, str(BUILDER))
import server
import engine


def trial(out, six):
    book = engine.parse_xlsx((BUILDER / "Demo.xlsx").read_bytes())
    book["Stops"] = book["Stops"][:3]
    book["Service dates"] = [["service_id","date"],["S","20270108"]]
    book["Times"] = [["Stop ID","Stop","Trip 01"], ["001",book["Stops"][1][1],"23:55"],
                     ["999",book["Stops"][2][1],"24:10"]]
    if six:
        book["Trips"] = [["Trip","route_id","service_id"],["Trip 01",book["Routes"][1][0],"S"]]
    name = "six" if six else "grid"
    raw = server.build_corrected_xlsx(book,engine)
    (out / f"{name}-invalid.xlsx").write_bytes(raw)
    start = time.perf_counter()
    book = engine.parse_xlsx(raw)
    try:
        engine.build_zip(book)
    except ValueError as exc:
        assert "Times!A3" in str(exc), exc
    else:
        raise AssertionError("999 accepted")
    book["Times"][2][0] = "002"
    fixed = server.build_corrected_xlsx(book,engine)
    data = engine.build_zip(engine.parse_xlsx(fixed))
    print(name, "parse to first ZIP ms",round(1000*(time.perf_counter()-start),2),"one correction Times!A3")
    assert data == engine.build_zip(book)
    (out / f"{name}.xlsx").write_bytes(fixed)
    path = out / f"{name}.zip"
    path.write_bytes(data)
    with ZipFile(path) as z:
        rows = csv.DictReader(z.read("stop_times.txt").decode().splitlines())
        assert [(r["stop_id"],r["departure_time"]) for r in rows] == [("001","23:55:00"),("002","24:10:00")]
    for row,value in zip(book["Times"],["Trip 02","10:00","10:15"]):
        row.append(value)
    if six:
        book["Trips"].append(["Trip 02",book["Routes"][1][0],"S"])
    second = out / f"{name}-v2.zip"
    second.write_bytes(engine.build_zip(book))
    for other, expected in ((path,(0,0)),(second,(1,2))):
        result = cli("diff",str(path),str(other),"--date-a","2027-01-08","--date-b","2027-01-08")
        (out / (other.stem+".json")).write_text(json.dumps(result,indent=2))
        s = result["summary"]
        assert (s["trips_delta"],s["departures_delta"]) == expected
        if path == other:
            assert all(r["status"]=="unchanged" for k in ("routes","stops") for r in result[k])
    return data


if __name__ == "__main__":
    jar = Path(sys.argv[1]).resolve()
    assert sha256(jar.read_bytes()) == VALIDATOR_SHA256
    out = Path("out/operator")
    out.mkdir(parents=True,exist_ok=True)
    assert trial(out,False) == trial(out,True)
    print("Both formats identical",sha256((out/"grid.zip").read_bytes()))
    for name in ("grid","grid-v2"):
        validate(name,out/(name+".zip"),jar,"java",out/(name+"-validator"))
