import json

import pytest

from statusline import pet


@pytest.fixture(autouse=True)
def no_real_transcript_reads(monkeypatch):
    def unexpected_read(path):
        pytest.fail("Transcript size must be mocked")

    monkeypatch.setattr(pet.os.path, "getsize", unexpected_read)


@pytest.mark.parametrize(
    ("used", "expected"),
    [
        (-2000, 0),
        (-200000, 0),
        (-1, 0),
        (0, 0),
        (2000, 1),
        (100000, 50),
        (198000, 99),
        (200000, 99),
        (400000, 99),
        (1e308, 99),
        (-1e308, 0),
    ],
)
def test_token_percentage_is_bounded(used, expected):
    pct = pet.context_pct({"used_tokens": used, "context_window": 200000})
    assert 0 <= pct <= 99
    assert pct == expected


@pytest.mark.parametrize(
    ("used", "window", "expected"),
    [
        pytest.param(-(10**400), 200000, 0, id="huge-negative-integer"),
        pytest.param(-(10**400), 200000.0, 0, id="huge-negative-float-window"),
        pytest.param(10**400, 200000, 99, id="huge-overfull-integer"),
        pytest.param(10**400, 200000.0, 99, id="huge-overfull-float-window"),
        pytest.param(10**400, 10**400, 99, id="huge-full-window"),
        pytest.param(10**399, 10**400, 10, id="huge-integer-ratio"),
        pytest.param(5 * 10**399, 10**400, 50, id="huge-integer-half"),
        pytest.param(1e307, 1e308, 10, id="large-finite-float-ratio"),
        pytest.param(5e307, 1e308, 50, id="large-finite-float-half"),
        pytest.param(1e308, 10**309, 10, id="float-huge-integer-window"),
        pytest.param(5e307, 10**309, 5, id="float-huge-integer-five-percent"),
        pytest.param(10**307, 1e308, 10, id="integer-large-float-window"),
        pytest.param(1e308, 10**400, 0, id="float-tiny-fraction"),
        pytest.param(0, 10**400, 0, id="zero-huge-window"),
        pytest.param(-2000, 10**400, 0, id="negative-huge-window"),
        pytest.param(58000.0, 200000, 29, id="float-integer-boundary"),
        pytest.param(58000, 200000.0, 29, id="integer-float-boundary"),
        pytest.param(58000.0, 200000.0, 29, id="float-float-boundary"),
        pytest.param(603, 1005.0, 60, id="integer-float-sixty-percent"),
        pytest.param(603.0, 1005.0, 60, id="float-float-sixty-percent"),
    ],
)
def test_finite_json_token_percentages(used, window, expected):
    data = json.loads(json.dumps({"used_tokens": used, "context_window": window}))
    pct = pet.context_pct(data)
    assert 0 <= pct <= 99
    assert pct == expected


@pytest.mark.parametrize(
    "key", ["used_percentage", "percent_used", "percentage", "context_percentage"]
)
def test_valid_percentage_takes_priority(key):
    assert pet.context_pct({key: 37.9, "used_tokens": -2000}) == 37


@pytest.mark.parametrize("percentage", [0, 100])
def test_explicit_percentage_bounds(percentage):
    assert pet.context_pct({"used_percentage": percentage}) == min(percentage, 99)


@pytest.mark.parametrize("nonfinite", [float("nan"), float("inf"), float("-inf")])
def test_nonfinite_usage_falls_back_to_transcript(nonfinite, monkeypatch):
    assert pet.context_pct({"used_tokens": nonfinite}) is None
    monkeypatch.setattr(pet.os.path, "getsize", lambda path: 200000)
    assert pet.context_pct(
        {"used_tokens": nonfinite, "transcript_path": "synthetic-transcript.jsonl"}
    ) == 25


@pytest.mark.parametrize("nonfinite", [float("nan"), float("inf"), float("-inf")])
def test_nonfinite_window_uses_default(nonfinite):
    assert pet.context_pct({"used_tokens": 100000, "context_window": nonfinite}) == 50


@pytest.mark.parametrize("nonfinite", [float("nan"), float("inf"), float("-inf")])
def test_nonfinite_percentage_preserves_valid_field_priority(nonfinite):
    assert pet.context_pct(
        {"used_percentage": nonfinite, "percent_used": 37, "used_tokens": 100000}
    ) == 37
    assert pet.context_pct(
        {"used_percentage": nonfinite, "used_tokens": 100000}
    ) == 50


@pytest.mark.parametrize(
    "data",
    [
        {"tokens_used": 100000, "context_window_size": 200000},
        {"usage": {"input_tokens": 100000, "context_window": 200000}},
        {"usage": {"context_used": 100000}, "context_window": 200000},
    ],
)
def test_token_aliases_and_nesting(data):
    assert pet.context_pct(data) == 50


@pytest.mark.parametrize("window", [0, -1, 1000])
def test_small_or_invalid_window_uses_default(window):
    assert pet.context_pct({"used_tokens": 100000, "context_window": window}) == 50


@pytest.mark.parametrize(("size", "expected"), [(200000, 25), (800000, 99)])
def test_transcript_fallback(size, expected, monkeypatch):
    monkeypatch.setattr(pet.os.path, "getsize", lambda path: size)
    assert pet.context_pct({"transcript_path": "synthetic-transcript.jsonl"}) == expected


def test_missing_transcript_returns_none(monkeypatch):
    assert pet.context_pct({}) is None

    def missing_transcript(path):
        raise OSError("Synthetic missing transcript")

    monkeypatch.setattr(pet.os.path, "getsize", missing_transcript)
    assert pet.context_pct({"transcript_path": "synthetic-transcript.jsonl"}) is None
