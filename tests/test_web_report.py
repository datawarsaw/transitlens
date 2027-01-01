"""Contract tests for the standalone TransitLens report."""

import json
from html import escape
from html.parser import HTMLParser

import pytest

from transitlens.export import report_to_stops_geojson
from transitlens.models import (
    AmbiguityWarning,
    DiffReport,
    DiffSummary,
    FeedProvenance,
    ResolvedParameters,
    RouteDiffRecord,
    StopDiffRecord,
)
from transitlens.web_report import render_interactive_report


@pytest.fixture
def report():
    return DiffReport(
        feed_a=FeedProvenance(label="Winter", sha256="a" * 64, size_bytes=1, files_present=[]),
        feed_b=FeedProvenance(label="Spring", sha256="b" * 64, size_bytes=2, files_present=[]),
        parameters=ResolvedParameters(
            resolved_date_a="2026-01-05", resolved_date_b="2026-04-06",
            date_resolution_mode="explicit_pair", stop_move_threshold_m=1,
            spatial_churn_threshold_m=50,
        ),
        summary=DiffSummary(
            routes_added=1, routes_removed=1, routes_changed=1,
            stops_changed=1, trips_delta=-4, departures_delta=7,
            overnight_trips_a=2, overnight_trips_b=3, ambiguity_count=2,
        ),
        routes=[
            RouteDiffRecord(route_id="R1", route_short_name="X7", route_long_name="North pier",
                            status="changed", trips_a=3, trips_b=5, trips_delta=2),
            RouteDiffRecord(route_id="R2", status="removed", trips_a=9, trips_delta=-9),
            RouteDiffRecord(route_id="R3", status="added", trips_b=3, trips_delta=3),
        ],
        stops=[StopDiffRecord(stop_id="S1", stop_name="Łódź", status="changed",
                              stop_lat_b=51.75, stop_lon_b=19.45, moved_meters=12.5,
                              departures_delta=7)],
        ambiguities=[
            AmbiguityWarning(code="STOP_ID_CHURN_SUSPECTED", message="Nearby stop"),
            AmbiguityWarning(code="OTHER", severity="info", message="Second caveat"),
        ],
    )


class Document(HTMLParser):
    def __init__(self, markup):
        super().__init__()
        self.tags = []
        self.feed(markup)
        self.close()

    def handle_starttag(self, tag, attrs):
        self.tags.append((tag, dict(attrs)))


def payload(markup):
    raw = markup.split('<script type="application/json" id="data">', 1)[1].split("</script>", 1)[0]
    return json.loads(raw)


def test_provenance_metrics_and_caveats(report):
    page = render_interactive_report(report, report_to_stops_geojson(report))
    assert page.startswith("<!doctype html>")
    for text in ("Feed A · Winter", "Feed B · Spring", "2026-01-05", "2026-04-06",
                 "explicit_pair", "SCHEDULED", "observed ridership", "+1 / -1 / ~1",
                 "+0 / -0 / ~1", "<dd>-4</dd>", "<dd>+7</dd>", "2 → 3", "<dd>2</dd>",
                 "STOP_ID_CHURN_SUSPECTED", "Nearby stop", "OTHER", "Second caveat"):
        assert text in page
    for feed in (report.feed_a, report.feed_b):
        assert feed.sha256[:12] in page and feed.sha256[:13] not in page


def test_accessible_controls_and_offline_resources(report):
    page = render_interactive_report(report, report_to_stops_geojson(report))
    tags = Document(page).tags
    assert {"header", "main", "section", "footer", "canvas", "table"} <= {t for t, _ in tags}
    assert any(t == "a" and a.get("href") == "#main" for t, a in tags)
    assert any(t == "canvas" and a.get("tabindex") == "0" for t, a in tags)
    assert any(t == "label" and a.get("for") == "search" for t, a in tags)
    assert any(t == "input" and a.get("id") == "search" for t, a in tags)
    assert {a["data-status"]: a["aria-pressed"] for _, a in tags if "data-status" in a} == {
        "all": "true", "added": "false", "removed": "false", "changed": "false",
    }
    assert {a["data-sort"] for _, a in tags if "data-sort" in a} == {
        "route_id", "trips_b", "trips_delta",
    }
    for _, attrs in tags:
        for key in ("src", "href"):
            if key in attrs:
                assert attrs[key].startswith(("#", "data:"))
    assert not any(token in page for token in ("fetch(", "XMLHttpRequest", "@import", "url("))


def test_untrusted_text_and_json_roundtrip(report):
    attack = """</script><img src=x onerror=alert(1)><!--<script>"'&Ł"""
    report.feed_a.label = report.parameters.date_resolution_mode = attack
    report.ambiguities[0].code = report.ambiguities[0].message = attack
    report.metric_disclaimer = report.routes[0].route_long_name = report.stops[0].stop_name = attack
    page = render_interactive_report(report, report_to_stops_geojson(report))
    assert page.count(escape(attack)) == 5
    assert attack not in page and "innerHTML" not in page
    tags = [t for t, _ in Document(page).tags]
    assert tags.count("script") == 2 and "img" not in tags
    data = payload(page)
    assert data["routes"][0]["route_long_name"] == attack
    assert data["stops"][0]["properties"]["stop_name"] == attack


def test_empty_diff(report):
    report.routes.clear()
    report.stops.clear()
    report.ambiguities.clear()
    report.summary = DiffSummary()
    page = render_interactive_report(report, report_to_stops_geojson(report))
    assert payload(page) == {"routes": [], "stops": [], "lines": []}
    assert "None detected." in page and "No matching routes." in page
    assert "No matching map features." in page


def test_optional_route_shapes_and_stop_fields(report):
    stops = report_to_stops_geojson(report)
    lines = {
        "type": "FeatureCollection", "metadata": {"truncated": True},
        "features": [{
            "type": "Feature", "properties": {"route_id": "R1", "status": "changed"},
            "geometry": {"type": "LineString", "coordinates": [[19.44, 51.74], [19.46, 51.76]]},
        }],
    }
    page = render_interactive_report(report, stops, lines)
    data = payload(page)
    assert data["lines"] == lines["features"]
    assert data["stops"] == stops["features"]
    assert "subset of route shapes" in page
    assert [r["route_id"] for r in data["routes"]] == ["R1", "R2", "R3"]
    assert data["routes"][0]["route_short_name"] == "X7"
    assert payload(render_interactive_report(report, stops))["lines"] == []


def test_comparison_uses_full_hash(report):
    same = report.model_copy(update={"feed_b": report.feed_a})
    other = report.feed_a.model_copy(update={"sha256": "a" * 63 + "b"})
    similar = report.model_copy(update={"feed_b": other})
    assert "Same snapshot" in render_interactive_report(same, {})
    assert "Different snapshots" in render_interactive_report(similar, {})
