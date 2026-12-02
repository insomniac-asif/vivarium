import importlib.util
import json
from pathlib import Path

import pytest
from PIL import Image


SCRIPT = Path(__file__).resolve().parents[1] / "skills/hatch-pet/scripts/split_atlas.py"
spec = importlib.util.spec_from_file_location("split_atlas", SCRIPT)
splitter = importlib.util.module_from_spec(spec)
spec.loader.exec_module(splitter)


@pytest.mark.parametrize("populated_optional", [False, True], ids=["empty", "populated"])
def test_split_preserves_frame_contract_and_pixels(tmp_path, populated_optional):
    atlas_path = tmp_path / "synthetic-atlas.png"
    out_dir = tmp_path / "frames"
    with Image.new("RGBA", (1536, 2288)) as atlas:
        for row in range(11):
            for col in range(8):
                left, top = col * 192, row * 208
                atlas.paste(
                    (row * 19, col * 31, row * 13 + col * 7, 193),
                    (left, top, left + 192, top + 208),
                )
                # Asymmetric markers catch crop offsets and preserve hidden RGB.
                atlas.putpixel((left, top), (17, 29, 41, 0))
                atlas.putpixel((left + 191, top), (53, 67, 79, 1))
                atlas.putpixel((left, top + 207), (83, 97, 109, 127))
                atlas.putpixel((left + 191, top + 207), (113, 131, 149, 255))
        # An empty optional cell can contain RGB; only alpha determines presence.
        atlas.paste((151, 163, 179, 0), (1152, 0, 1344, 208))
        if populated_optional:
            atlas.putpixel((1152 + 37, 83), (181, 193, 211, 1))
        atlas.save(atlas_path)

    manifest = splitter.split_atlas(atlas_path, out_dir)

    # Pin the public contract independently of the splitter's constants/helpers.
    states = [
        ("idle", [280, 110, 110, 140, 140, 320]),
        ("running-right", [120] * 7 + [220]),
        ("running-left", [120] * 7 + [220]),
        ("waving", [140] * 3 + [280]),
        ("jumping", [140] * 4 + [280]),
        ("failed", [140] * 7 + [240]),
        ("waiting", [150] * 5 + [260]),
        ("running", [120] * 5 + [220]),
        ("review", [150] * 5 + [280]),
    ]
    expected_files = []
    for row, (state, durations) in enumerate(states):
        for col, duration in enumerate(durations):
            expected_files.append(
                {
                    "file": f"{state}/{col:02d}.png",
                    "state": state,
                    "row": row,
                    "col": col,
                    "frame": col,
                    "durationMs": duration,
                }
            )
        if state == "idle" and populated_optional:
            expected_files.append(
                {
                    "file": "idle/06.png",
                    "state": "idle",
                    "row": 0,
                    "col": 6,
                    "frame": 6,
                    "durationMs": None,
                    "optional": True,
                }
            )
    look_names = [
        "000", "022.5", "045", "067.5", "090", "112.5", "135", "157.5",
        "180", "202.5", "225", "247.5", "270", "292.5", "315", "337.5",
    ]
    for index, name in enumerate(look_names):
        expected_files.append(
            {
                "file": f"look/{name}.png",
                "state": "look",
                "row": 9 + index // 8,
                "col": index % 8,
                "angleDeg": index * 22.5,
            }
        )

    files = manifest["files"]
    assert sum(f["state"] != "look" and not f.get("optional") for f in files) == 57
    assert sum(f["state"] == "look" for f in files) == 16
    assert manifest == {
        "atlas": str(atlas_path),
        "cellSize": [192, 208],
        "grid": [8, 11],
        "fileCount": 74 if populated_optional else 73,
        "files": expected_files,
    }
    assert json.loads((out_dir / "frames-manifest.json").read_text(encoding="utf-8")) == manifest
    assert {path.relative_to(out_dir).as_posix() for path in out_dir.rglob("*") if path.is_file()} == {
        "frames-manifest.json", *(entry["file"] for entry in expected_files)
    }
    with Image.open(atlas_path) as atlas:
        for entry in expected_files:
            left, top = entry["col"] * 192, entry["row"] * 208
            with atlas.crop((left, top, left + 192, top + 208)) as expected:
                with Image.open(out_dir / entry["file"]) as actual:
                    assert actual.mode == "RGBA", entry["file"]
                    assert actual.size == (192, 208), entry["file"]
                    assert actual.tobytes() == expected.tobytes(), entry["file"]


@pytest.mark.parametrize("size", [(1535, 2288), (1536, 2287), (2288, 1536)])
def test_wrong_dimensions_fail_before_output_creation(tmp_path, size):
    atlas_path = tmp_path / "wrong-size.png"
    out_dir = tmp_path / "not-created" / "frames"
    with Image.new("RGBA", size) as atlas:
        atlas.save(atlas_path)

    with pytest.raises(
        ValueError,
        match=rf"atlas is {size[0]}x{size[1]}, contract requires 1536x2288",
    ):
        splitter.split_atlas(atlas_path, out_dir)

    assert not out_dir.parent.exists()
    assert list(tmp_path.iterdir()) == [atlas_path]
