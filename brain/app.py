"""FastAPI service that compiles English rules into validated JSON ASTs stored in Redis."""

from __future__ import annotations

import json
import os
from typing import Any

import redis.asyncio as aioredis
from redis.exceptions import RedisError
import uvicorn
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel

from brain.compiler import CompilationError, compile_rule
from brain.providers import LLMProvider, ProviderError, ProviderTimeoutError, create_provider

REDIS_URL = os.getenv("REDIS_URL", "redis://localhost:6379")
BRAIN_PORT = int(os.getenv("BRAIN_PORT", "8000"))
RULES_HASH_KEY = "rules"


class CompileRequest(BaseModel):
    text: str


def create_app(provider: LLMProvider | None = None, redis_client: Any = None) -> FastAPI:
    app = FastAPI(title="QuantStream Brain", version="0.1.0")
    llm = provider if provider is not None else create_provider()
    redis_conn = redis_client if redis_client is not None else aioredis.from_url(REDIS_URL, decode_responses=True)

    @app.get("/health")
    async def health() -> dict[str, Any]:
        return {"status": "healthy", "provider": llm.name, "model": llm.model}

    async def _run_compile(text: str) -> dict[str, Any]:
        try:
            return await compile_rule(text, llm)
        except CompilationError as exc:
            raise HTTPException(
                status_code=422,
                detail={
                    "error": "Could not compile a valid rule",
                    "errors": exc.errors,
                    "attempts": exc.attempts,
                    "latency_ms": exc.latency_ms,
                },
            ) from exc
        except ProviderTimeoutError as exc:
            raise HTTPException(status_code=504, detail={"error": str(exc)}) from exc
        except ProviderError as exc:
            raise HTTPException(status_code=502, detail={"error": str(exc)}) from exc

    @app.post("/rules/compile")
    async def compile_only(body: CompileRequest) -> dict[str, Any]:
        return await _run_compile(body.text)

    @app.post("/rules", status_code=201)
    async def compile_and_store(body: CompileRequest) -> dict[str, Any]:
        result = await _run_compile(body.text)
        rule = result["rule"]
        try:
            await redis_conn.hset(RULES_HASH_KEY, rule["id"], json.dumps(rule))
        except RedisError as exc:
            raise HTTPException(status_code=503, detail={"error": "Redis unavailable"}) from exc
        return {**result, "stored": True}

    @app.get("/rules")
    async def list_rules() -> dict[str, Any]:
        try:
            raw = await redis_conn.hgetall(RULES_HASH_KEY)
        except RedisError as exc:
            raise HTTPException(status_code=503, detail={"error": "Redis unavailable"}) from exc
        rules: list[dict[str, Any]] = []
        for rule_id, value in raw.items():
            try:
                rules.append(json.loads(value))
            except json.JSONDecodeError:
                rules.append({"id": rule_id, "error": "invalid JSON in Redis"})
        return {"rules": rules}

    @app.delete("/rules/{rule_id}")
    async def delete_rule(rule_id: str) -> dict[str, Any]:
        try:
            removed = await redis_conn.hdel(RULES_HASH_KEY, rule_id)
        except RedisError as exc:
            raise HTTPException(status_code=503, detail={"error": "Redis unavailable"}) from exc
        if not removed:
            raise HTTPException(status_code=404, detail={"error": f'Rule "{rule_id}" not found'})
        return {"deleted": True, "id": rule_id}

    return app


def _build_default_app() -> FastAPI:
    return create_app()


app = _build_default_app()

if __name__ == "__main__":
    uvicorn.run("brain.app:app", host="0.0.0.0", port=BRAIN_PORT, reload=False)
