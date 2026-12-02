import importlib.util
from pathlib import Path

import pytest
from PIL import Image


# Keep the fixture independent of the validator's tables: docs/format.md defines
# nine standard rows followed by two fully populated look-direction rows.
REQUIRED_ROWS = [
    ("idle", 6),
    ("running-right", 8),
    ("running-left", 8),
    ("waving", 4),
    ("jumping", 5),
    ("failed", 8),
    ("waiting", 6),
    ("running", 6),
    ("review", 6),
    ("look-000-157", 8),
    ("look-180-337", 8),
]


@pytest.fixture(scope="module")
def validator():
    path = (
        Path(__file__).resolve().parents[1]
        / "skills/hatch-pet/scripts/validate_atlas.py"
    )
    spec = importlib.util.spec_from_file_location("validate_atlas", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def set_cell_alpha(image, col, row, alpha):
    # A single barely visible pixel at the far edge must count as occupied.
    image.putpixel(((col + 1) * 192 - 1, (row + 1) * 208 - 1), (20, 40, 60, alpha))


@pytest.fixture
def atlas_image():
    # Nonzero RGB with zero alpha must still count as transparent.
    with Image.new("RGBA", (1536, 2288), (20, 40, 60, 0)) as image:
        for row, (_, used) in enumerate(REQUIRED_ROWS):
            for col in range(used):
                set_cell_alpha(image, col, row, 1)
        yield image


def validate_image(validator, image, tmp_path):
    path = tmp_path / "synthetic-atlas.png"
    image.save(path)
    return validator.validate(path)


def test_minimal_valid_atlas(validator, atlas_image, tmp_path):
    report = validate_image(validator, atlas_image, tmp_path)

    assert report["ok"] is True
    assert report["errors"] == []
    assert report["warnings"] == []
    assert set(report["rows"]) == {name for name, _ in REQUIRED_ROWS}
    for row, (name, used) in enumerate(REQUIRED_ROWS):
        assert report["rows"][name] == {
            "row": row,
            "used_columns": used,
            "optional_columns": 1 if row == 0 else 0,
            "nonempty": [True] * used + [False] * (8 - used),
            "ok": True,
        }


@pytest.mark.parametrize(
    ("row", "name", "col"),
    [
        pytest.param(row, name, col, id=f"{name}-{col}")
        for row, (name, used) in enumerate(REQUIRED_ROWS)
        for col in range(used)
    ],
)
def test_missing_required_cell(validator, atlas_image, tmp_path, row, name, col):
    set_cell_alpha(atlas_image, col, row, 0)
    report = validate_image(validator, atlas_image, tmp_path)

    assert report["ok"] is False
    assert report["warnings"] == []
    assert len(report["errors"]) == 1
    kind = "look" if row >= 9 else "used"
    assert f"row {row} ({name}): {kind} cell {col} is empty" in report["errors"][0]
    assert report["rows"][name]["ok"] is False
    assert report["rows"][name]["nonempty"][col] is False


def test_populated_optional_idle_cell_warns(validator, atlas_image, tmp_path):
    set_cell_alpha(atlas_image, 6, 0, 1)
    report = validate_image(validator, atlas_image, tmp_path)

    assert report["ok"] is True
    assert report["errors"] == []
    assert report["warnings"] == [
        "row 0 (idle): optional cell 6 is populated (extra frame)"
    ]
    assert report["rows"]["idle"]["ok"] is True
    assert report["rows"]["idle"]["nonempty"] == [True] * 7 + [False]


@pytest.mark.parametrize(
    ("row", "name", "col"),
    [
        pytest.param(row, name, col, id=f"{name}-{col}")
        for row, (name, used) in enumerate(REQUIRED_ROWS[:9])
        for col in range(used + (1 if row == 0 else 0), 8)
    ],
)
def test_populated_forbidden_cell(validator, atlas_image, tmp_path, row, name, col):
    set_cell_alpha(atlas_image, col, row, 1)
    report = validate_image(validator, atlas_image, tmp_path)

    assert report["ok"] is False
    assert report["warnings"] == []
    assert len(report["errors"]) == 1
    assert (
        f"row {row} ({name}): cell {col} must be fully transparent"
        in report["errors"][0]
    )
    assert report["rows"][name]["ok"] is False
    assert report["rows"][name]["nonempty"][col] is True


@pytest.mark.parametrize("size", [(1535, 2288), (1537, 2288), (1536, 2287), (1536, 2289)])
def test_wrong_dimensions_fail_before_cell_checks(validator, tmp_path, monkeypatch, size):
    def unexpected_cell_check(*args):
        pytest.fail("Cell occupancy must not be checked at the wrong dimensions")

    monkeypatch.setattr(validator, "cell_has_pixels", unexpected_cell_check)
    with Image.new("RGBA", size) as image:
        report = validate_image(validator, image, tmp_path)

    assert report["ok"] is False
    assert report["errors"] == [
        f"atlas is {size[0]}x{size[1]}; contract requires exactly 1536x2288"
    ]
    assert report["warnings"] == []
    assert report["rows"] == {}
