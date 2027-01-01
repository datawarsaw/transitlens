"""WDS staging, Pages delays, live checks and rollback. No network: all I/O is faked."""
import json
import re
from pathlib import Path

import pytest
from scripts import stage_wds
from scripts.stage_wds import LIVE, PAGES, ROOT, stage

ROW = b"2027-01-08 . SHA-256 <code>123456789abc</code>"
REPORT = b"Scheduled service comparison" + ROW * 2 + b"</html>"
LANDING = f'<a href="{PAGES}">demo</a></html>'.encode()
OLD, NEW = "11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222"


class Clock:
    def __init__(self):
        self.now = 0.0
        self.pauses = []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.pauses.append(seconds)
        self.now += seconds


def test_incomplete_report_keeps_previous(tmp_path):
    previous = tmp_path / "index.html"
    previous.write_bytes(b"last good")
    with pytest.raises(ValueError):
        stage(b"<html>", b"", b"", tmp_path)
    assert previous.read_bytes() == b"last good"


def test_stage_three_pages(tmp_path):
    dest = tmp_path / "assets"
    hashes = stage(REPORT, LANDING, b"</html>", dest)
    assert set(hashes) == {"index.html", "home/index.html", "builder/index.html", "_headers"}
    assert (dest / "index.html").read_bytes() == REPORT


def test_landing_must_keep_current_pages_links(tmp_path):
    with pytest.raises(ValueError):
        stage(REPORT, f'<a href="{LIVE}">demo</a></html>'.encode(), b"</html>", tmp_path / "assets")
    site = (ROOT / "site/index.html").read_bytes()
    assert PAGES.encode() in site and f'href="{LIVE}'.encode() not in site


def pages(responses):
    """Each call takes the next response; the last one repeats."""
    calls = []

    def get(url, **_):
        calls.append(url)
        item = responses[min(len(calls), len(responses)) - 1]
        if isinstance(item, Exception):
            raise item
        return item[0], {}, item[1]

    return get, calls


def wait_pages(responses, timeout=900):
    clock, (get, calls) = Clock(), pages(responses)
    attempts = stage_wds.wait_for(
        lambda left: stage_wds.pages_problem({"": b"new"}, "a" * 40, get, left),
        timeout=timeout, sleep=clock.sleep, clock=clock,
    )
    return attempts, clock, calls


def test_pages_delay_stale_copy_and_network_errors_are_retried():
    attempts, clock, calls = wait_pages([OSError("reset"), (404, b""), (200, b"old"), (200, b"new")])
    assert attempts == 4
    assert clock.pauses == [5, 10, 20]
    assert calls[0] == f"{PAGES}?rev={'a' * 12}"


def test_stale_pages_time_out_within_the_bound():
    with pytest.raises(TimeoutError, match="another revision"):
        wait_pages([(200, b"old")], timeout=900)
    clock = Clock()
    with pytest.raises(TimeoutError):
        stage_wds.wait_for(lambda _: "stale", timeout=900, sleep=clock.sleep, clock=clock)
    assert clock.now == 900 - stage_wds.LAST_ATTEMPT and max(clock.pauses) == 60 and len(clock.pauses) < 25


def slow_pages(clock, seconds, *, new_from=0.0):
    """Each request takes ``seconds``, ignoring its timeout; Pages is fresh from ``new_from``."""
    timeouts = []

    def get(url, *, timeout):
        timeouts.append(timeout)
        fresh = clock.now >= new_from
        clock.now += seconds(clock.now) if callable(seconds) else seconds
        return 200, {}, b"new" if fresh else b"old"

    return get, timeouts


def wait_slow(clock, get, *, timeout=900, routes=("",)):
    return stage_wds.wait_for(
        lambda left: stage_wds.pages_problem(dict.fromkeys(routes, b"new"), "a" * 40, get, left),
        timeout=timeout, sleep=clock.sleep, clock=clock,
    )


def test_success_at_929_s_misses_a_900_s_deadline():
    clock = Clock()
    # Stale until the last attempt at 890 s, whose successful answer then takes 39 s.
    get, timeouts = slow_pages(clock, lambda now: 39 if now >= 890 else 0, new_from=890)
    with pytest.raises(TimeoutError, match="only after the deadline"):
        wait_slow(clock, get)
    assert clock.now == 929
    assert timeouts[0] == 30 and timeouts[-1] == 10


@pytest.mark.parametrize("seconds", [10, 9.5])
def test_success_within_the_budget_is_accepted(seconds):
    clock = Clock()
    get, _ = slow_pages(clock, lambda now: seconds if now >= 890 else 0, new_from=890)
    assert wait_slow(clock, get) > 1
    assert clock.now == 890 + seconds


def test_request_timeouts_shrink_to_the_budget_and_stop_at_zero():
    clock = Clock()
    get, timeouts = slow_pages(clock, 8)
    with pytest.raises(TimeoutError, match="deadline passed"):
        wait_slow(clock, get, timeout=12, routes=("", "home/", "builder/"))
    # The third route gets no request: the first two used the whole budget.
    assert timeouts == [12, 4] and clock.pauses == []


@pytest.fixture
def assets(tmp_path):
    dest = tmp_path / "assets"
    stage(REPORT, LANDING, b"<p>builder</p></html>", dest)
    return dest


def live_site(assets, *, drop_header=None, stale=0, redirect=301):
    rules = stage_wds.header_rules((assets / "_headers").read_text(encoding="utf-8"))
    state = {"stale": stale}

    def get(url, **_):
        route = url.split(stage_wds.LIVE_HOST + "/", 1)[1]
        if url.startswith("http:"):
            return redirect, {"location": LIVE + route}, b""
        headers = stage_wds.expected_headers(rules, route)
        headers.pop(drop_header, None)
        body = (assets / stage_wds.ROUTES[route]).read_bytes()
        if state["stale"]:
            state["stale"] -= 1
            body = b"old"
        return 200, headers, body

    return get


def test_each_route_has_a_content_security_policy(assets):
    rules = stage_wds.header_rules((assets / "_headers").read_text(encoding="utf-8"))
    for route in stage_wds.ROUTES:
        headers = stage_wds.expected_headers(rules, route)
        assert headers["x-content-type-options"] == "nosniff" and headers["x-frame-options"] == "DENY"
        policy = headers["content-security-policy"]
        assert "default-src 'none'" in policy and "frame-ancestors 'none'" in policy
        assert "unsafe-eval" not in policy and "*" not in policy
    builder = stage_wds.expected_headers(rules, "builder/")["content-security-policy"]
    assert "connect-src https://router.project-osrm.org;" in builder
    assert "connect-src" not in stage_wds.expected_headers(rules, "")["content-security-policy"]


def test_live_check_reports_bytes_headers_and_redirect(assets):
    assert stage_wds.live_problem(assets, live_site(assets)) is None
    assert "staged bytes" in stage_wds.live_problem(assets, live_site(assets, stale=1))
    missing = live_site(assets, drop_header="content-security-policy")
    assert "content-security-policy" in stage_wds.live_problem(assets, missing)
    assert "https" in stage_wds.live_problem(assets, live_site(assets, redirect=200))


def cloudflare(deploy_error=None, rollback_works=True):
    state = {"version": OLD, "commands": []}

    def run(*args):
        state["commands"].append(args[0])
        if args[0] == "deploy":
            state["version"] = NEW
            if deploy_error:
                raise deploy_error
        elif rollback_works:
            state["version"] = args[1]

    return state, run


def publish(assets, get, **kwargs):
    state, run = cloudflare(**kwargs)
    clock, notes = Clock(), []

    def go():
        stage_wds.publish(assets, version_now=lambda timeout=None: state["version"], run=run, get=get,
                          note=notes.append, sleep=clock.sleep, clock=clock)

    return go, state, notes


def test_publish_waits_for_propagation_without_rollback(assets):
    go, state, _ = publish(assets, live_site(assets, stale=2))
    go()
    assert state == {"version": NEW, "commands": ["deploy"]}


@pytest.mark.parametrize("error", [None, RuntimeError("deploy failed"), KeyboardInterrupt()])
def test_publish_failure_restores_previous_version(assets, error):
    get = live_site(assets) if error else live_site(assets, stale=10**6)
    go, state, notes = publish(assets, get, deploy_error=error)
    with pytest.raises(type(error) if error else TimeoutError):
        go()
    assert state == {"version": OLD, "commands": ["deploy", "rollback"]}
    assert notes[0] == f"Rollback version {OLD}" and notes[-1] == f"Restored {OLD}"


def test_failed_rollback_is_not_reported_as_restored(assets):
    go, state, notes = publish(assets, live_site(assets, stale=10**6), rollback_works=False)
    with pytest.raises(TimeoutError, match="active version"):
        go()
    assert not any(note.startswith("Restored") for note in notes)
    with pytest.raises(ValueError):
        stage_wds.rollback("latest; rm -rf", version_now=lambda: OLD, run=lambda *a: pytest.fail("ran"))


@pytest.mark.parametrize("seconds, version, commands", [(40, NEW, ["deploy"]), (60, OLD, ["deploy", "rollback"])])
def test_publish_counts_request_time_against_its_300_s(assets, seconds, version, commands):
    state, run = cloudflare()
    clock, site, timeouts = Clock(), live_site(assets), []

    def get(url, *, timeout, **kwargs):
        timeouts.append(timeout)
        clock.now += seconds  # Six requests: 240 s is in time, 360 s is not.
        return site(url)

    def go():
        stage_wds.publish(assets, version_now=lambda timeout=None: state["version"], run=run, get=get,
                          note=lambda _: None, sleep=clock.sleep, clock=clock)

    if version == NEW:
        go()
    else:
        with pytest.raises(TimeoutError, match="deadline"):
            go()
    assert state == {"version": version, "commands": commands}
    assert max(timeouts) == 30 and min(timeouts) > 0


@pytest.mark.parametrize("seconds", [30, 121])
def test_rollback_confirmation_must_arrive_within_120_s(seconds):
    state, run = cloudflare()
    clock, timeouts = Clock(), []

    def version_now(timeout):
        timeouts.append(timeout)
        clock.now += seconds
        return state["version"]

    def go():
        stage_wds.rollback(OLD, version_now=version_now, run=run, sleep=clock.sleep, clock=clock)

    if seconds <= 120:
        go()
    else:
        with pytest.raises(TimeoutError, match="only after the deadline"):
            go()
    assert state["commands"] == ["rollback"] and timeouts == [30]


def test_rollback_request_timeout_shrinks_to_the_budget():
    clock, timeouts = Clock(), []

    def version_now(timeout):
        timeouts.append(timeout)
        return NEW

    with pytest.raises(TimeoutError, match="active version"):
        stage_wds.rollback(OLD, version_now=version_now, run=lambda *a: None, sleep=clock.sleep, clock=clock)
    assert timeouts[0] == 30 and timeouts[-1] == stage_wds.LAST_ATTEMPT


def test_current_version_passes_its_timeout_to_the_api():
    seen = []

    def get(url, **kwargs):
        seen.append(kwargs["timeout"])
        versions = [{"version_id": OLD, "percentage": 100}]
        return 200, {}, json.dumps({"result": {"deployments": [{"versions": versions}]}}).encode()

    assert stage_wds.current_version("t", get) == stage_wds.current_version("t", get, timeout=7) == OLD
    assert seen == [30, 7]


def test_workflow_gates():
    text = (ROOT / ".github/workflows/wds.yml").read_text(encoding="utf-8")
    assert not re.search(r"^  page_build:", text, re.M)
    assert "environment: production" in text
    publish_job = text.split("\n  publish:", 1)[1].split("\n  rollback:", 1)[0]
    assert "vars.WDS_ENABLED == 'true'" in publish_job
    # CI and SHA gates run again after the environment approval, before the deploy.
    assert publish_job.index("actions/workflows/ci.yml/runs") < publish_job.index("stage_wds.py publish")
    assert "secrets." not in text.split("\n  prepare:", 1)[1].split("\n  publish:", 1)[0]
    for action in re.findall(r"uses: (\S+)", text):
        assert re.fullmatch(r"[\w./-]+@[0-9a-f]{40}", action), action
    assert Path(ROOT / "wds/wrangler.json").is_file()
