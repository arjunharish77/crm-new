"""A provider that refuses or stalls must never leave the caller in silence (22 Dec 2026 review).

The SDKs retry a refused request on their own, honouring "try again in N seconds" for up to two
minutes, and Pipecat's first-reply limit only applies when a separate option is on. On the free
Groq tier that meant a rate-limited reply simply never came: no error, no switch to the other AI,
dead air. These tests run the real Groq, Claude and Whisper services against a stand-in server
that answers 429 with Retry-After: 30, or doesn't answer at all, and require each to give up
within a couple of seconds, after a single request.
"""

import asyncio
import io
import time
import wave

import pytest
from aiohttp import web
from pipecat.frames.frames import TranscriptionFrame
from pipecat.processors.aggregators.llm_context import LLMContext

from app.services import FastClaudeLLM, FastGroqLLM, GroqWhisperSTT


class StandIn:
    """A local HTTP server: every path answers 429 "retry in 30 s", except /slow/*, which never answers in time."""

    def __init__(self, transcription: dict | None = None):
        self.requests: list[str] = []
        self.transcription = transcription
        self._runner: web.AppRunner | None = None
        self.base = ""

    async def handle(self, request: web.Request):
        self.requests.append(request.path)
        await request.read()
        if request.path.startswith("/slow/"):
            await asyncio.sleep(4)
            return web.json_response({})
        if self.transcription is not None and request.path.endswith("/audio/transcriptions"):
            return web.json_response(self.transcription)
        body = {"error": {"message": "Rate limit reached: tokens per minute", "type": "tokens", "code": "rate_limit_exceeded"}}
        if "/anthropic/" in request.path:
            body = {"type": "error", "error": {"type": "rate_limit_error", "message": "Rate limited"}}
        return web.json_response(body, status=429, headers={"retry-after": "30"})

    async def __aenter__(self):
        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", self.handle)
        self._runner = web.AppRunner(app)
        await self._runner.setup()
        site = web.TCPSite(self._runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        self.base = f"http://127.0.0.1:{port}"
        return self

    async def __aexit__(self, *exc):
        await self._runner.cleanup()


def wav_bytes(seconds: float = 0.5) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(16000)
        handle.writeframes(b"\x00\x00" * int(16000 * seconds))
    return buffer.getvalue()


def context():
    return LLMContext(messages=[{"role": "user", "content": "Hello"}])


def groq(base: str, timeout: float = 1.0):
    return FastGroqLLM(api_key="test", base_url=base, settings=FastGroqLLM.Settings(model="openai/gpt-oss-20b"), first_reply_timeout=timeout)


def test_groq_refusal_fails_at_once_without_hidden_retries():
    async def run():
        async with StandIn() as server:
            llm = groq(f"{server.base}/openai/v1")
            started = time.monotonic()
            with pytest.raises(Exception) as caught:
                await llm.get_chat_completions(context())
            return time.monotonic() - started, server.requests, caught.value

    elapsed, requests, error = asyncio.run(run())
    assert elapsed < 2, f"waited {elapsed:.1f}s on a refusal"
    assert len(requests) == 1, f"retried {len(requests) - 1} times"
    assert "429" in str(error) or "rate" in str(error).lower()


def test_groq_that_doesnt_start_replying_times_out():
    async def run():
        async with StandIn() as server:
            llm = groq(f"{server.base}/slow/v1", timeout=1.0)
            started = time.monotonic()
            with pytest.raises(asyncio.TimeoutError):
                await llm.get_chat_completions(context())
            return time.monotonic() - started

    assert asyncio.run(run()) < 2.5


def test_claude_refusal_fails_at_once_without_hidden_retries():
    async def run():
        async with StandIn() as server:
            llm = FastClaudeLLM(api_key="test", base_url=f"{server.base}/anthropic", settings=FastClaudeLLM.Settings(model="claude-haiku-5-5"), first_reply_timeout=1.0)
            params = {"model": "claude-haiku-5-5", "max_tokens": 20, "messages": [{"role": "user", "content": "Hello"}], "stream": True}
            started = time.monotonic()
            with pytest.raises(Exception):
                await llm._create_message_stream(llm._client.messages.create, params)
            return time.monotonic() - started, server.requests

    elapsed, requests = asyncio.run(run())
    assert elapsed < 2, f"waited {elapsed:.1f}s on a refusal"
    assert len(requests) == 1, f"retried {len(requests) - 1} times"


def test_claude_that_doesnt_start_replying_times_out():
    async def run():
        async with StandIn() as server:
            llm = FastClaudeLLM(api_key="test", base_url=f"{server.base}/slow", settings=FastClaudeLLM.Settings(model="claude-haiku-5-5"), first_reply_timeout=1.0)
            params = {"model": "claude-haiku-5-5", "max_tokens": 20, "messages": [{"role": "user", "content": "Hello"}], "stream": True}
            started = time.monotonic()
            with pytest.raises(asyncio.TimeoutError):
                await llm._create_message_stream(llm._client.messages.create, params)
            return time.monotonic() - started

    assert asyncio.run(run()) < 2.5


def test_whisper_refusal_asks_the_caller_to_repeat_instead_of_waiting():
    failures: list[str] = []

    async def on_failure(reason: str):
        failures.append(reason)

    async def run():
        async with StandIn() as server:
            stt = GroqWhisperSTT(api_key="test", prompt=None, current_language=lambda: "hi", base_url=f"{server.base}/openai/v1", request_timeout=1.0, on_failure=on_failure)
            started = time.monotonic()
            frames = [frame async for frame in stt.run_stt(wav_bytes())]
            return time.monotonic() - started, server.requests, frames

    elapsed, requests, frames = asyncio.run(run())
    assert elapsed < 2, f"waited {elapsed:.1f}s on a refusal"
    assert len(requests) == 1
    assert not any(isinstance(frame, TranscriptionFrame) for frame in frames)
    assert failures == ["rate_limited"]


def test_whisper_hearing_urdu_keeps_the_text_without_a_second_request():
    async def run():
        transcription = {"text": "मुझे फीस जाननी है", "language": "urdu", "duration": 1.0, "segments": []}
        async with StandIn(transcription=transcription) as server:
            stt = GroqWhisperSTT(api_key="test", prompt=None, current_language=lambda: "hi", base_url=f"{server.base}/openai/v1", request_timeout=1.0)
            frames = [frame async for frame in stt.run_stt(wav_bytes())]
            return server.requests, frames

    requests, frames = asyncio.run(run())
    assert len(requests) == 1, "Whisper was asked twice for one utterance"
    texts = [frame.text for frame in frames if isinstance(frame, TranscriptionFrame)]
    assert texts == ["मुझे फीस जाननी है"]
