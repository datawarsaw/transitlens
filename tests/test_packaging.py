"""Build real distributions from a copy with planted dependencies and test scratch."""
import shutil
import subprocess
from pathlib import Path

import pytest
from scripts import check_dist

ROOT = Path(__file__).resolve().parents[1]
JUNK = (
    "node_modules/left-pad/index.js",
    "builder/offline/pdf/node_modules/pdfjs-dist/build.mjs",
    "pytest-of-someone/pytest-0/feed.zip",
    "tests/pytest-of-ci/scratch.txt",
    "builder/__pycache__/engine.cpython-312.pyc",
    "scripts/debug.log",
    "out/report.html",
    "test-results/trace.txt",
)


def test_distributions_leave_out_dependencies_and_scratch(tmp_path):
    uv = shutil.which("uv")
    if not uv:
        pytest.skip("uv is not installed")
    source = tmp_path / "source"
    shutil.copytree(ROOT, source, ignore=shutil.ignore_patterns(
        ".git", ".venv", "node_modules", "out", "dist", "data", "pytest-of-*", "__pycache__", ".pytest_cache"))
    for name in JUNK:
        path = source / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("planted", encoding="utf-8")
    subprocess.run([uv, "build", "--no-sources", "--quiet", "--out-dir", str(tmp_path / "dist")],
                   cwd=source, check=True, timeout=300)
    built = sorted((tmp_path / "dist").glob("transitlens-*"))
    assert [path.suffix for path in built] == [".whl", ".gz"]
    for path in built:
        assert check_dist.problems(path) == []


def test_checker_rejects_planted_members(tmp_path):
    import zipfile
    wheel = tmp_path / "x.whl"
    with zipfile.ZipFile(wheel, "w") as archive:
        archive.writestr("node_modules/a.js", "")
    found = check_dist.problems(wheel)
    assert "forbidden member node_modules/a.js" in found
    assert "missing transitlens/cli.py" in found
