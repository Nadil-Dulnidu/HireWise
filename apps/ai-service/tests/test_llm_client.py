from unittest.mock import MagicMock, patch
from langchain_openai import ChatOpenAI

from ai_service.core.config import settings
from ai_service.llm.client import (
    MockStructuredLLM,
    get_llm,
    get_structured_llm,
    is_openai_configured,
)
from ai_service.models.schemas import JobAnalysis


def test_is_openai_configured_handles_empty_and_placeholders(monkeypatch):
    monkeypatch.setattr(settings, "OPENAI_API_KEY", None)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    assert is_openai_configured() is False

    for placeholder in ("", "sk-your-openai-api-key-here", "your_openai_key", "placeholder-key"):
        monkeypatch.setattr(settings, "OPENAI_API_KEY", placeholder)
        assert is_openai_configured() is False

    monkeypatch.setattr(settings, "OPENAI_API_KEY", "sk-test-real-looking-key-1234567890")
    assert is_openai_configured() is True


def test_get_llm_returns_none_without_key(monkeypatch):
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "sk-your-openai-api-key-here")
    assert get_llm() is None


def test_get_llm_initializes_chat_openai(monkeypatch):
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "sk-test-real-looking-key-1234567890")
    monkeypatch.setattr(settings, "OPENAI_MODEL", "gpt-4o-mini")
    monkeypatch.setattr(settings, "OPENAI_BASE_URL", None)

    llm = get_llm(temperature=0.2, max_tokens=1024)
    assert isinstance(llm, ChatOpenAI)
    assert llm.model_name == "gpt-4o-mini"
    assert llm.temperature == 0.2
    assert llm.max_tokens == 1024


def test_get_structured_llm_uses_mock_or_openai(monkeypatch):
    monkeypatch.setattr(settings, "OPENAI_API_KEY", "")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    assert isinstance(get_structured_llm(JobAnalysis), MockStructuredLLM)

    mock_llm = MagicMock()
    mock_structured = MagicMock()
    mock_llm.with_structured_output.return_value = mock_structured
    with patch("ai_service.llm.client.get_llm", return_value=mock_llm):
        structured = get_structured_llm(JobAnalysis, model="gpt-4o", temperature=0.3)
        assert structured is mock_structured
        mock_llm.with_structured_output.assert_called_once_with(JobAnalysis)
