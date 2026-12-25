"""Bounded on-disk response cache keyed by (provider, model, prompt hash, input)."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

MAX_CACHE_BYTES = 20 * 1024 * 1024  # 20 MB hard cap
DEFAULT_CACHE_PATH = Path(__file__).resolve().parent / "cache" / "responses.json"


def make_cache_key(provider: str, model: str, system_prompt: str, user_prompt: str) -> str:
    payload = f"{provider}|{model}|{hashlib.sha256(system_prompt.encode('utf-8')).hexdigest()}|{user_prompt}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


class ResponseCache:
    def __init__(self, path: Path = DEFAULT_CACHE_PATH, max_bytes: int = MAX_CACHE_BYTES) -> None:
        self.path = path
        self.max_bytes = max_bytes
        self._data: dict[str, str] = {}
        self._load()

    def _load(self) -> None:
        if not self.path.exists():
            return
        try:
            if self.path.stat().st_size > self.max_bytes:
                return
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                self._data = {str(k): str(v) for k, v in raw.items()}
        except (OSError, ValueError):
            self._data = {}

    def get(self, key: str) -> str | None:
        return self._data.get(key)

    def put(self, key: str, value: str) -> None:
        self._data[key] = value

    def save(self) -> None:
        encoded = json.dumps(self._data, separators=(",", ":")).encode("utf-8")
        # Drop oldest keys if cache grows past max_bytes so disk usage stays bounded.
        while len(encoded) > self.max_bytes and self._data:
            oldest_key = next(iter(self._data))
            del self._data[oldest_key]
            encoded = json.dumps(self._data, separators=(",", ":")).encode("utf-8")
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_bytes(encoded)
