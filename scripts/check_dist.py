"""Fail when a built wheel or sdist carries dependencies, test scratch or local output."""
from __future__ import annotations

import hashlib
import re
import sys
import tarfile
import zipfile
from pathlib import Path

FORBIDDEN = re.compile(
    r"(^|/)(node_modules|pytest-of-[^/]*|__pycache__|\.venv|\.pytest_cache|\.git|\.wrangler|"
    r"playwright-report|test-results)(/|$)|^(out|dist|build|data)/|\.(py[cod]|log|jar|zip)$"
)
MAX_BYTES = {".whl": 1_000_000, ".gz": 8_000_000}


def members(path: Path) -> list[str]:
    if path.suffix == ".whl":
        with zipfile.ZipFile(path) as archive:
            return archive.namelist()
    with tarfile.open(path) as archive:  # Drop the "name-version/" prefix.
        return [member.name.split("/", 1)[1] for member in archive.getmembers() if member.isfile()]


def problems(path: Path) -> list[str]:
    names = members(path)
    found = [f"forbidden member {name}" for name in names if FORBIDDEN.search(name)]
    if path.suffix == ".whl":
        found += [
            f"unexpected wheel member {name}" for name in names
            if not re.match(r"(transitlens|geoquery_mcp|transitlens-[^/]+\.dist-info)/", name)
        ]
    required = ["transitlens/cli.py", "geoquery_mcp/server.py"]
    if path.suffix != ".whl":
        required = [f"src/{name}" for name in required] + [
            "pyproject.toml", "LICENSE", "README.md", "builder/engine.py", "builder/offline/index.html",
        ]
    found += [f"missing {name}" for name in required if name not in names]
    if path.stat().st_size > MAX_BYTES[path.suffix]:
        found.append(f"{path.stat().st_size} bytes exceeds {MAX_BYTES[path.suffix]}")
    return found


def main(paths: list[str]) -> int:
    if not paths:
        print("usage: check_dist.py DIST_FILE...", file=sys.stderr)
        return 2
    failed = False
    for path in map(Path, paths):
        found = problems(path)
        failed = failed or bool(found)
        data = path.read_bytes()
        print(f"{'FAIL' if found else 'PASS'} {path.name}: {len(members(path))} files, {len(data)} bytes, "
              f"sha256 {hashlib.sha256(data).hexdigest()}")
        for problem in found[:20]:
            print("  " + problem)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
