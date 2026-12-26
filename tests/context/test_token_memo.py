"""Unchanged message parts are tokenized once, whatever their size."""

import pytest

from utils import token_estimator


@pytest.mark.parametrize("text", ["a short tool argument", "word " * 2000])
def test_repeat_estimates_do_not_tokenize_again(monkeypatch, text):
    token_estimator.clear_cache()
    calls = []
    real = token_estimator._encoded_len
    monkeypatch.setattr(token_estimator, "_encoded_len", lambda enc, s: calls.append(s) or real(enc, s))
    first = token_estimator.estimate_tokens(text, "gpt-4")
    assert first > 0
    assert token_estimator.estimate_tokens(text, "gpt-4") == first
    assert len(calls) == 1
    token_estimator.clear_cache()
