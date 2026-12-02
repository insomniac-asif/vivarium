import importlib.util
from pathlib import Path


try:
    from PIL import Image
except ModuleNotFoundError as exc:
    if exc.name != "PIL":
        raise

    import sys
    from types import ModuleType, SimpleNamespace

    # Keep the focused test runnable in dependency-minimal environments while
    # preserving the Pillow RGBA semantics that exposed this regression.
    _SAVED_IMAGES = {}

    class _SyntheticImage:
        def __init__(self, size, color):
            self.size = size
            self._pixels = [color] * (size[0] * size[1])

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc_value, traceback):
            return False

        def copy(self):
            image = _SyntheticImage(self.size, (0, 0, 0, 0))
            image._pixels = self._pixels.copy()
            return image

        def putpixel(self, position, color):
            x, y = position
            self._pixels[y * self.size[0] + x] = color

        def save(self, path):
            _SAVED_IMAGES[Path(path)] = self.copy()

        def load(self):
            return None

        def convert(self, mode):
            assert mode == "RGBA"
            return self.copy()

    class _ChannelDifference:
        def __init__(self, size, pixels):
            self.size = size
            self._pixels = pixels

        def getbbox(self):
            changed = [
                (index % self.size[0], index // self.size[0])
                for index, value in enumerate(self._pixels)
                if value
            ]
            if not changed:
                return None
            xs, ys = zip(*changed)
            return min(xs), min(ys), max(xs) + 1, max(ys) + 1

    class _RgbaDifference:
        def __init__(self, left, right):
            self._channels = [
                _ChannelDifference(
                    left.size,
                    [
                        abs(a[index] - b[index])
                        for a, b in zip(left._pixels, right._pixels)
                    ],
                )
                for index in range(4)
            ]

        def split(self):
            return tuple(self._channels)

        def getbbox(self):
            # Match Pillow's default RGBA behavior that exposed the defect:
            # an unchanged alpha band can hide RGB-only differences.
            return self._channels[3].getbbox()

    Image = SimpleNamespace(
        new=lambda mode, size, color: _SyntheticImage(size, color),
        open=lambda path: _SAVED_IMAGES[Path(path)].copy(),
    )
    image_chops = SimpleNamespace(
        difference=lambda left, right: _RgbaDifference(left, right)
    )
    pil = ModuleType("PIL")
    pil.Image = Image
    pil.ImageChops = image_chops
    sys.modules["PIL"] = pil


SCRIPT_PATH = (
    Path(__file__).parents[1]
    / "skills"
    / "hatch-pet"
    / "scripts"
    / "compose_atlas.py"
)
SPEC = importlib.util.spec_from_file_location("compose_atlas", SCRIPT_PATH)
assert SPEC is not None and SPEC.loader is not None
COMPOSE_ATLAS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(COMPOSE_ATLAS)


def save_reference(tmp_path, image):
    reference_path = tmp_path / "reference.png"
    image.save(reference_path)
    return reference_path


def test_verify_rejects_rgb_difference_with_equal_alpha(tmp_path):
    reference = Image.new("RGBA", (2, 2), (0, 0, 0, 255))
    atlas = reference.copy()
    atlas.putpixel((1, 0), (255, 0, 0, 255))
    reference_path = save_reference(tmp_path, reference)
    errors = []

    assert COMPOSE_ATLAS.verify(atlas, reference_path, errors) is False
    assert errors == [
        f"verify: pixels differ from {reference_path} in bbox (1, 0, 2, 1)"
    ]


def test_verify_accepts_identical_images(tmp_path):
    atlas = Image.new("RGBA", (2, 2), (10, 20, 30, 40))
    reference_path = save_reference(tmp_path, atlas)
    errors = []

    assert COMPOSE_ATLAS.verify(atlas, reference_path, errors) is True
    assert errors == []


def test_verify_rejects_alpha_only_difference(tmp_path):
    reference = Image.new("RGBA", (2, 2), (10, 20, 30, 40))
    atlas = reference.copy()
    atlas.putpixel((0, 1), (10, 20, 30, 41))
    reference_path = save_reference(tmp_path, reference)
    errors = []

    assert COMPOSE_ATLAS.verify(atlas, reference_path, errors) is False
    assert errors == [
        f"verify: pixels differ from {reference_path} in bbox (0, 1, 1, 2)"
    ]


def test_verify_preserves_size_mismatch_diagnostic(tmp_path):
    atlas = Image.new("RGBA", (3, 2), (0, 0, 0, 0))
    reference = Image.new("RGBA", (2, 2), (0, 0, 0, 0))
    reference_path = save_reference(tmp_path, reference)
    errors = []

    assert COMPOSE_ATLAS.verify(atlas, reference_path, errors) is False
    assert errors == ["verify: reference is (2, 2), atlas is (3, 2)"]
