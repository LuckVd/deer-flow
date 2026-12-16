"""Regressions for the skill-creator eval viewer (generate_review.py)."""

import importlib.util
import json
import runpy
import sys
from pathlib import Path

import pytest


@pytest.fixture
def viewer():
    script = (
        Path(__file__).resolve().parents[2]
        / "skills/public/skill-creator/eval-viewer/generate_review.py"
    )
    spec = importlib.util.spec_from_file_location(
        "skill_creator_generate_review", script
    )
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    # Match skill_loader: never leave a scripts/__pycache__ in the skill tree.
    previous_dont_write_bytecode = sys.dont_write_bytecode
    sys.dont_write_bytecode = True
    try:
        spec.loader.exec_module(module)
    finally:
        sys.dont_write_bytecode = previous_dont_write_bytecode
    return module


def write_run(root, *, bom):
    run_dir = root / "eval-1" / "with_skill" / "run-1"
    (run_dir / "outputs").mkdir(parents=True)
    encoding = "utf-8-sig" if bom else "utf-8"
    (run_dir / "eval_metadata.json").write_text(
        json.dumps({"eval_id": 7, "prompt": "Do the thing"}), encoding=encoding
    )
    (run_dir / "grading.json").write_text(
        json.dumps({"summary": {"pass_rate": 1.0}}), encoding=encoding
    )
    return run_dir


@pytest.mark.parametrize("bom", [False, True], ids=["plain", "bom"])
def test_build_run_reads_metadata_and_grading(viewer, tmp_path, bom):
    run_dir = write_run(tmp_path, bom=bom)

    run = viewer.build_run(tmp_path, run_dir)

    assert run["prompt"] == "Do the thing"
    assert run["eval_id"] == 7
    assert run["grading"] == {"summary": {"pass_rate": 1.0}}


@pytest.mark.parametrize("bom", [False, True], ids=["plain", "bom"])
def test_load_previous_iteration_reads_feedback(viewer, tmp_path, bom):
    write_run(tmp_path, bom=bom)
    encoding = "utf-8-sig" if bom else "utf-8"
    (tmp_path / "feedback.json").write_text(
        json.dumps(
            {"reviews": [{"run_id": "eval-1-with-skill-run-1", "feedback": "Try harder"}]}
        ),
        encoding=encoding,
    )

    previous = viewer.load_previous_iteration(tmp_path)

    assert previous["eval-1-with-skill-run-1"]["feedback"] == "Try harder"


@pytest.mark.parametrize("bom", [False, True], ids=["plain", "bom"])
def test_static_cli_embeds_bom_prefixed_benchmark(
    viewer, tmp_path, bom, monkeypatch
):
    write_run(tmp_path, bom=bom)
    benchmark = tmp_path / "benchmark.json"
    benchmark.write_text(
        json.dumps({"run_summary": {"with_skill": {"pass_rate": {"mean": 1.0}}}}),
        encoding="utf-8-sig" if bom else "utf-8",
    )
    out = tmp_path / "review.html"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            str(viewer.__file__),
            str(tmp_path),
            "--benchmark",
            str(benchmark),
            "--static",
            str(out),
        ],
    )

    with pytest.raises(SystemExit) as excinfo:
        runpy.run_path(viewer.__file__, run_name="__main__")

    assert excinfo.value.code == 0
    html = out.read_text(encoding="utf-8")
    assert "const EMBEDDED_DATA" in html
    assert '"benchmark"' in html
    assert "run_summary" in html
