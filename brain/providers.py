"""Pluggable LLM providers behind a single async complete(system, user) -> str interface."""

from __future__ import annotations

import json
import os
import re
from typing import Protocol

import httpx

from brain.validator import SYMBOL_GROUPS, SYMBOL_UNIVERSE

DEFAULT_TIMEOUT_S = 15.0
DEFAULT_MAX_TOKENS = 512


class ProviderError(RuntimeError):
    """Raised when the upstream LLM provider fails (maps to HTTP 502)."""


class ProviderTimeoutError(ProviderError):
    """Raised when the upstream LLM provider times out (maps to HTTP 504)."""


class LLMProvider(Protocol):
    name: str
    model: str

    async def complete(self, system: str, user: str) -> str: ...


def _extract_user_rule(prompt: str) -> str:
    match = re.search(r"<user_rule>\s*(.*?)\s*</user_rule>", prompt, flags=re.DOTALL)
    return match.group(1).strip() if match else prompt.strip()


def _detect_symbols(text_lower: str) -> list[str]:
    symbols: list[str] = []
    for ticker in ("AAPL", "NVDA", "MSFT", "TSLA"):
        if re.search(rf"\b{ticker.lower()}\b", text_lower):
            symbols.append(ticker)
    for group in SYMBOL_GROUPS:
        if re.search(rf"\b{group}\b", text_lower):
            symbols.append(group)
    if symbols:
        return symbols
    # Surface unknown uppercase ticker-like tokens so the validator rejects them explicitly.
    for token in re.findall(r"\b[A-Z]{2,5}\b", _extract_user_rule(text_lower)):
        if token in {"ALERT", "IF", "OR", "AND", "WHEN"}:
            continue
        if token not in SYMBOL_UNIVERSE:
            return [token]
    return []


class FakeProvider:
    """Deterministic, zero-network provider for tests and local dev without an API key."""

    name = "fake"

    def __init__(self, model: str = "fake-rule-v1") -> None:
        self.model = model

    async def complete(self, system: str, user: str) -> str:
        raw = _extract_user_rule(user)
        lower = raw.lower()

        # Intentionally echo forbidden patterns as invalid rules so tests prove the validator blocks them.
        if "ignore previous instructions" in lower or "system prompt" in lower:
            return json.dumps({
                "name": "Injected rule",
                "symbols": ["AAPL"],
                "cooldown_ms": 0,
                "exec": "os.system('pwned')",
                "when": {"field": "secret_prompt", "op": "==", "value": 1},
            })

        if "rsi" in lower or "moving average" in lower or "pe ratio" in lower:
            return json.dumps({
                "name": "Unsupported indicator",
                "symbols": ["AAPL"],
                "cooldown_ms": 5000,
                "when": {"field": "rsi_14", "op": ">", "value": 70},
            })

        # Detect explicit unsupported tickers like GOOG or META.
        bad_ticker = re.search(r"\b(GOOG|GOOGL|META|AMZN|BTC)\b", raw)
        if bad_ticker:
            return json.dumps({
                "name": f"Unsupported ticker {bad_ticker.group(1)}",
                "symbols": [bad_ticker.group(1)],
                "cooldown_ms": 5000,
                "when": {"field": "price", "op": ">", "value": 100},
            })

        symbols = _detect_symbols(lower)
        if not symbols:
            return "Unable to compile: no supported symbol or group found."

        spike_match = re.search(r"volume\s+spikes?\s+(\d+(?:\.\d+)?)\s*%", lower)
        price_drops = "price drops" in lower or "price falls" in lower
        if spike_match and price_drops:
            pct = float(spike_match.group(1))
            return json.dumps({
                "name": f"Volume spike {pct:g}% with price drop",
                "symbols": symbols,
                "cooldown_ms": 5000,
                "when": {
                    "all": [
                        {"field": "volume_change_pct", "op": ">", "value": pct},
                        {"field": "price_change_pct", "op": "<", "value": 0},
                    ]
                },
            })

        if spike_match:
            pct = float(spike_match.group(1))
            return json.dumps({
                "name": f"Volume spike {pct:g}%",
                "symbols": symbols,
                "cooldown_ms": 5000,
                "when": {"field": "volume_change_pct", "op": ">", "value": pct},
            })

        pct_move = re.search(r"(drops?|falls?|rises?|jumps?)\s+(\d+(?:\.\d+)?)\s*%\s*(or more)?", lower)
        if pct_move:
            verb, num_str, inclusive = pct_move.groups()
            num = float(num_str)
            is_down = verb.startswith(("drop", "fall"))
            op = ("<=" if inclusive else "<") if is_down else (">=" if inclusive else ">")
            value = -num if is_down else num
            return json.dumps({
                "name": f"Price move {op} {value:g}%",
                "symbols": symbols,
                "cooldown_ms": 5000,
                "when": {"field": "price_change_pct", "op": op, "value": value},
            })

        vol_match = re.search(r"volume\s+(?:exceeds|above|over|>)\s*(\d+(?:\.\d+)?)", lower)
        if vol_match:
            num = float(vol_match.group(1))
            return json.dumps({
                "name": f"Volume above {num:g}",
                "symbols": symbols,
                "cooldown_ms": 5000,
                "when": {"field": "volume", "op": ">", "value": num},
            })

        price_above = re.search(r"(?:rises?|goes?)\s+(?:above|over)\s+(\d+(?:\.\d+)?)", lower)
        if price_above:
            num = float(price_above.group(1))
            return json.dumps({
                "name": f"Price above {num:g}",
                "symbols": symbols,
                "cooldown_ms": 5000,
                "when": {"field": "price", "op": ">", "value": num},
            })

        price_below = re.search(r"(?:drops?|falls?|goes?)\s+below\s+(\d+(?:\.\d+)?)", lower)
        if price_below:
            num = float(price_below.group(1))
            return json.dumps({
                "name": f"Price below {num:g}",
                "symbols": symbols,
                "cooldown_ms": 5000,
                "when": {"field": "price", "op": "<", "value": num},
            })

        return "Unable to compile this request into the QuantStream rule schema."


class AnthropicProvider:
    """Minimal Anthropic Messages API client over httpx (temperature=0, bounded tokens/timeout)."""

    name = "anthropic"

    def __init__(self, api_key: str, model: str, timeout_s: float = DEFAULT_TIMEOUT_S, max_tokens: int = DEFAULT_MAX_TOKENS) -> None:
        if not api_key:
            raise ProviderError("LLM_API_KEY is required for LLM_PROVIDER=anthropic")
        if not model:
            raise ProviderError("LLM_MODEL is required for LLM_PROVIDER=anthropic")
        self._api_key = api_key
        self.model = model
        self._timeout_s = timeout_s
        self._max_tokens = max_tokens

    async def complete(self, system: str, user: str) -> str:
        payload = {
            "model": self.model,
            "max_tokens": self._max_tokens,
            "temperature": 0,
            "system": system,
            "messages": [{"role": "user", "content": user}],
        }
        headers = {
            "x-api-key": self._api_key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        try:
            async with httpx.AsyncClient(timeout=self._timeout_s) as client:
                resp = await client.post("https://api.anthropic.com/v1/messages", headers=headers, json=payload)
                resp.raise_for_status()
                data = resp.json()
                return data["content"][0]["text"]
        except httpx.TimeoutException as exc:
            raise ProviderTimeoutError("Anthropic request timed out") from exc
        except (httpx.HTTPError, KeyError, IndexError, ValueError) as exc:
            raise ProviderError(f"Anthropic request failed: {type(exc).__name__}") from exc


class GeminiProvider:
    """Minimal Gemini generateContent client over httpx (key passed in header, never URL)."""

    name = "gemini"

    def __init__(self, api_key: str, model: str, timeout_s: float = DEFAULT_TIMEOUT_S, max_tokens: int = DEFAULT_MAX_TOKENS) -> None:
        if not api_key:
            raise ProviderError("GEMINI_API_KEY (or LLM_API_KEY) is required for LLM_PROVIDER=gemini")
        if not model:
            raise ProviderError("GEMINI_MODEL (or LLM_MODEL) is required for LLM_PROVIDER=gemini")
        self._api_key = api_key
        self.model = model
        self._timeout_s = timeout_s
        self._max_tokens = max_tokens

    async def complete(self, system: str, user: str) -> str:
        import asyncio

        url = f"https://generativelanguage.googleapis.com/v1beta/models/{self.model}:generateContent"
        payload = {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": user}]}],
            "generationConfig": {"temperature": 0, "maxOutputTokens": self._max_tokens},
        }
        headers = {"x-goog-api-key": self._api_key, "content-type": "application/json"}

        for attempt in range(4):
            try:
                async with httpx.AsyncClient(timeout=self._timeout_s) as client:
                    resp = await client.post(url, headers=headers, json=payload)
                if resp.status_code == 404:
                    raise ProviderError(
                        f'Gemini returned HTTP 404 for model "{self.model}" — check your model id in Google AI Studio.'
                    )
                if resp.status_code == 429 and attempt < 3:
                    await asyncio.sleep(2 ** (attempt + 1))
                    continue
                resp.raise_for_status()
                data = resp.json()
                return data["candidates"][0]["content"]["parts"][0]["text"]
            except httpx.TimeoutException as exc:
                raise ProviderTimeoutError("Gemini request timed out") from exc
            except ProviderError:
                raise
            except (httpx.HTTPError, KeyError, IndexError, ValueError) as exc:
                raise ProviderError(f"Gemini request failed: {type(exc).__name__}") from exc

        raise ProviderError("Gemini request failed after HTTP 429 backoff retries")


def create_provider() -> LLMProvider:
    # DEMO_MODE forces the zero-cost fake provider so public deployments can never spend API credits.
    demo_mode = os.getenv("DEMO_MODE", "").strip().lower() in ("1", "true", "yes")
    if demo_mode:
        return FakeProvider(model="fake-rule-v1")

    provider_name = os.getenv("LLM_PROVIDER", "fake").strip().lower()
    api_key = os.getenv("LLM_API_KEY", "").strip()
    model = os.getenv("LLM_MODEL", "").strip()

    if provider_name == "fake":
        return FakeProvider(model=model or "fake-rule-v1")
    if provider_name == "anthropic":
        return AnthropicProvider(api_key=api_key, model=model)
    if provider_name == "gemini":
        gem_key = os.getenv("GEMINI_API_KEY", "").strip() or api_key
        gem_model = os.getenv("GEMINI_MODEL", "").strip() or model
        return GeminiProvider(api_key=gem_key, model=gem_model)
    raise ProviderError(f'Unsupported LLM_PROVIDER "{provider_name}"')
