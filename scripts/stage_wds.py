"""Stage, publish, verify and roll back the WDS asset set.

``stage`` waits for public GitHub Pages to serve the selected gh-pages revision, then writes one
immutable asset set. ``publish`` deploys it with Wrangler, checks the live bytes and headers, and
rolls back to the previous Worker version on any failure. ``rollback`` restores a recorded version.
Nothing here depends on a ``page_build`` event, which GITHUB_TOKEN builds never raise.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PAGES = "https://datawarsaw.github.io/transitlens/"
LIVE_HOST = "transitlens.wds.quest"
LIVE = f"https://{LIVE_HOST}/"
ROUTES = {"": "index.html", "home/": "home/index.html", "builder/": "builder/index.html"}
ACCOUNT_ID = "c91ce4d2bef080d87421b12a35bbc709"
WORKER = "wds-transitlens"
WRANGLER = "wrangler@4.166.0"
REQUEST_TIMEOUT = 30
LAST_ATTEMPT = 10  # Seconds kept back from the last pause, so that attempt can still finish in time.
VERSION_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fetch(url, *, headers=None, timeout=REQUEST_TIMEOUT, redirects=True):
    """Return ``(status, lower-cased headers, body)``. Network failures raise OSError."""
    request = urllib.request.Request(
        url, headers={"User-Agent": "transitlens-ci", "Cache-Control": "no-cache", **(headers or {})}
    )
    opener = urllib.request.build_opener() if redirects else urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(request, timeout=timeout) as response:
            status, found, body = response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        status, found, body = error.code, error.headers, error.read()
    return status, {key.lower(): value for key, value in found.items()}, body


def stage(report, landing, builder, dest):
    feeds = re.findall(rb"(\d{4}-\d\d-\d\d) .*?SHA-256 <code>([0-9a-f]{12})</code>", report)
    if len(feeds) != 2 or b"Scheduled service comparison" not in report or b"</html>" not in report:
        raise ValueError("Missing complete report with two dated snapshots")
    # Links stay on the current Pages site until WDS reaches parity.
    if PAGES.encode() not in landing or b"</html>" not in landing or b"</html>" not in builder:
        raise ValueError("Incomplete landing or Builder")
    files = {"_headers": (ROOT / "wds/_headers").read_bytes(),
             "index.html": report, "home/index.html": landing, "builder/index.html": builder}
    dest.mkdir(parents=True, exist_ok=False)
    for name, data in files.items():
        path = dest / name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(data)
    return {name: hashlib.sha256(data).hexdigest() for name, data in files.items()}


def wait_for(problem, *, timeout, delay=5.0, max_delay=60.0, sleep=time.sleep, clock=time.monotonic):
    """Call ``problem(left)`` with doubling pauses until it returns None. Return the number of attempts.

    ``timeout`` covers requests and pauses, and a success after it is a failure. ``left()`` returns the
    remaining seconds, to cap each request, and raises TimeoutError when there are none.
    """
    deadline = clock() + timeout
    attempts = 0

    def left():
        seconds = deadline - clock()
        if seconds <= 0:
            raise TimeoutError("the deadline passed")
        return seconds

    while True:
        attempts += 1
        found = problem(left)
        spare = deadline - clock()
        if found is None:
            if spare >= 0:
                return attempts
            found = "succeeded only after the deadline"
        if spare <= LAST_ATTEMPT:
            break
        print(f"Attempt {attempts}: {found}", file=sys.stderr, flush=True)
        sleep(min(delay, spare - LAST_ATTEMPT))
        if clock() >= deadline:  # The pause itself overran.
            break
        delay = min(delay * 2, max_delay)
    raise TimeoutError(f"Gave up after {attempts} attempts within {timeout:g} s: {found}")


def pages_problem(expected, revision, get=fetch, left=lambda: REQUEST_TIMEOUT):
    for route, data in expected.items():
        try:
            # The query keeps a CDN copy of an older build from answering.
            status, _, body = get(f"{PAGES}{route}?rev={revision[:12]}", timeout=min(REQUEST_TIMEOUT, left()))
        except OSError as error:
            return f"Pages /{route} unreachable: {error}"
        if status != 200:
            return f"Pages /{route} returned HTTP {status}"
        if body != data:
            return f"Pages /{route} still serves another revision"
    return None


def header_rules(text):
    rules, current = {}, None
    for line in text.splitlines():
        if not line.strip():
            continue
        if not line[0].isspace():
            current = rules.setdefault(line.strip(), {})
        else:
            name, value = line.split(":", 1)
            current[name.strip().lower()] = value.strip()
    return rules


def expected_headers(rules, route):
    path = "/" + route
    found = {}
    for pattern, headers in rules.items():
        if pattern == path or (pattern.endswith("*") and path.startswith(pattern[:-1])):
            found.update(headers)
    return found


def live_problem(assets, get=fetch, left=lambda: REQUEST_TIMEOUT):
    rules = header_rules((assets / "_headers").read_text(encoding="utf-8"))
    for route, name in ROUTES.items():
        try:
            status, headers, body = get(LIVE + route, timeout=min(REQUEST_TIMEOUT, left()))
            plain_status, plain_headers, _ = get(
                f"http://{LIVE_HOST}/{route}", redirects=False, timeout=min(REQUEST_TIMEOUT, left())
            )
        except OSError as error:
            return f"/{route} unreachable: {error}"
        if status != 200 or body != (assets / name).read_bytes():
            return f"/{route} does not serve the staged bytes (HTTP {status})"
        for header, value in expected_headers(rules, route).items():
            if headers.get(header) != value:
                return f"/{route} header {header} is {headers.get(header)!r}"
        if plain_status != 301 or plain_headers.get("location") != LIVE + route:
            return f"/{route} is not redirected from http to https"
    return None


def current_version(token, get=fetch, timeout=REQUEST_TIMEOUT):
    url = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/workers/scripts/{WORKER}/deployments"
    status, _, body = get(url, headers={"Authorization": f"Bearer {token}"}, timeout=timeout)
    if status != 200:
        raise RuntimeError(f"Cloudflare deployments API returned HTTP {status}")
    versions = json.loads(body)["result"]["deployments"][0]["versions"]
    if len(versions) != 1 or versions[0]["percentage"] != 100:
        raise RuntimeError("Expected a single version at 100%")
    return versions[0]["version_id"]


def wrangler(*args):
    npx = shutil.which("npx") or "npx"
    subprocess.run([npx, "--yes", WRANGLER, *args, "--config", str(ROOT / "wds/wrangler.json")], check=True,
                   timeout=600)


def rollback(version, *, version_now, run=wrangler, sleep=time.sleep, clock=time.monotonic):
    if not VERSION_ID.fullmatch(version):
        raise ValueError("Not a Worker version ID")
    run("rollback", version, "--yes")

    def problem(left):
        try:
            now = version_now(min(REQUEST_TIMEOUT, left()))
        except (OSError, RuntimeError, ValueError, LookupError) as error:
            return f"cannot read the active version: {error}"
        return None if now == version else f"active version is {now}"

    wait_for(problem, timeout=120, sleep=sleep, clock=clock)


def publish(assets, *, version_now, run=wrangler, get=fetch, note=print, sleep=time.sleep, clock=time.monotonic):
    previous = version_now()
    note(f"Rollback version {previous}")
    try:
        run("deploy")
        wait_for(lambda left: live_problem(assets, get, left), timeout=300, sleep=sleep, clock=clock)
    except BaseException:
        # A failed or interrupted deploy may still have switched versions, so always restore.
        note(f"Publication failed; restoring {previous}")
        rollback(previous, version_now=version_now, run=run, sleep=sleep, clock=clock)
        note(f"Restored {previous}")
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command", required=True)
    staging = commands.add_parser("stage", help="Read gh-pages from FETCH_HEAD and write the assets.")
    staging.add_argument("--out-dir", type=Path, default=Path("out/wds"))
    staging.add_argument("--wait", type=float, default=900, help="Seconds to wait for Pages.")
    publishing = commands.add_parser("publish")
    publishing.add_argument("--assets", type=Path, default=Path("out/wds"))
    restoring = commands.add_parser("rollback")
    restoring.add_argument("version")
    args = parser.parse_args(argv)

    if args.command == "stage":
        def git(*command):
            return subprocess.check_output(["git", *command])

        revision = git("rev-parse", "FETCH_HEAD").decode().strip()
        pages = {route: git("show", "FETCH_HEAD:" + ROUTES[route]) for route in ("", "home/")}
        wait_for(lambda left: pages_problem(pages, revision, left=left), timeout=args.wait)
        hashes = stage(pages[""], (ROOT / "site/index.html").read_bytes(),
                       (ROOT / "builder/offline/index.html").read_bytes(), args.out_dir)
        print(json.dumps({"main": git("rev-parse", "HEAD").decode().strip(), "gh_pages": revision,
                          "files": hashes}, indent=2))
        return

    token = os.environ["CLOUDFLARE_API_TOKEN"]
    if os.environ.get("CLOUDFLARE_ACCOUNT_ID") != ACCOUNT_ID:
        raise SystemExit("Unexpected Cloudflare account")

    def note(message):
        print(message, flush=True)
        if summary := os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(summary, "a", encoding="utf-8") as handle:
                handle.write(message + "\n")

    def version_now(timeout=REQUEST_TIMEOUT):
        return current_version(token, timeout=timeout)

    if args.command == "publish":
        publish(args.assets, version_now=version_now, note=note)
    else:
        rollback(args.version, version_now=version_now)
        note(f"Restored {args.version}")


if __name__ == "__main__":
    main()
