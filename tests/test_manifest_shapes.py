import importlib.util
import json
import sys
from pathlib import Path
from types import ModuleType

import pytest


MODULE_PATH = (
    Path(__file__).parents[1] / "skills" / "hatch-pet" / "scripts" / "compose_atlas.py"
)
_pil_stub = None
if importlib.util.find_spec("PIL") is None:
    # Manifest parsing does not use the script's image operations.
    _pil_stub = ModuleType("PIL")
    _pil_stub.Image = ModuleType("PIL.Image")
    _pil_stub.ImageChops = ModuleType("PIL.ImageChops")
    sys.modules["PIL"] = _pil_stub
SPEC = importlib.util.spec_from_file_location("compose_atlas", MODULE_PATH)
compose_atlas = importlib.util.module_from_spec(SPEC)
try:
    SPEC.loader.exec_module(compose_atlas)
finally:
    if _pil_stub is not None:
        del sys.modules["PIL"]


class SyntheticManifest:
    def __init__(self, payload):
        self.payload = payload

    def read_text(self, encoding):
        assert encoding == "utf-8"
        return json.dumps(self.payload)

    def __str__(self):
        return "frames-manifest.json"


def placements(payload):
    errors = []
    warnings = []
    result = compose_atlas.placements_from_manifest(
        Path("frames"), SyntheticManifest(payload), errors, warnings
    )
    return result, errors, warnings


@pytest.mark.parametrize("root", [[], "not-an-object"], ids=["list", "scalar"])
def test_non_object_manifest_root_falls_back(root):
    result, errors, warnings = placements(root)

    assert result is None
    assert errors == []
    assert len(warnings) == 1
    assert "unusable manifest" in warnings[0]
    assert "scanning layout" in warnings[0]


@pytest.mark.parametrize("files", [{}, "not-a-list", None])
def test_non_list_files_falls_back(files):
    result, errors, warnings = placements({"files": files})

    assert result is None
    assert errors == []
    assert len(warnings) == 1
    assert "unusable manifest" in warnings[0]
    assert "scanning layout" in warnings[0]


@pytest.mark.parametrize("entry", [None, [], "not-an-object"])
def test_non_object_entry_records_error(entry):
    result, errors, warnings = placements({"files": [entry]})

    assert result == []
    assert warnings == []
    assert len(errors) == 1
    assert "manifest entry" in errors[0]


def test_non_string_entry_file_records_error():
    entry = {"file": [], "row": 0, "col": 0}

    result, errors, warnings = placements({"files": [entry]})

    assert result == []
    assert warnings == []
    assert len(errors) == 1
    assert "manifest entry" in errors[0]


@pytest.mark.parametrize("state", [[], {}], ids=["list", "object"])
def test_non_string_entry_state_records_error(state):
    entry = {"file": "idle/00.png", "state": state, "row": 0, "col": 0}

    result, errors, warnings = placements({"files": [entry]})

    assert result == []
    assert warnings == []
    assert len(errors) == 1
    assert "manifest entry" in errors[0]


@pytest.mark.parametrize(
    ("coordinate", "value"),
    [("row", float("inf")), ("col", float("-inf"))],
)
def test_overflowing_entry_coordinate_records_error(coordinate, value):
    entry = {"file": "idle/00.png", "row": 0, "col": 0}
    entry[coordinate] = value

    result, errors, warnings = placements({"files": [entry]})

    assert result == []
    assert warnings == []
    assert len(errors) == 1
    assert "manifest entry" in errors[0]


def test_cell_bounds_and_duplicate_detection_are_preserved():
    result, errors, warnings = placements(
        {
            "files": [
                {"file": "outside.png", "row": 11, "col": 0},
                {"file": "first.png", "row": 0, "col": 0},
                {"file": "duplicate.png", "row": 0, "col": 0},
            ]
        }
    )

    assert result == [(Path("frames/first.png"), 0, 0, "?")]
    assert warnings == []
    assert len(errors) == 2
    assert "outside the 8x11 grid" in errors[0]
    assert "already used by first.png" in errors[1]


def test_valid_one_cell_manifest_keeps_placement():
    result, errors, warnings = placements(
        {
            "files": [
                {"file": "idle/00.png", "state": "idle", "row": 0, "col": 0}
            ]
        }
    )

    assert result == [(Path("frames/idle/00.png"), 0, 0, "idle")]
    assert errors == []
    assert warnings == []
