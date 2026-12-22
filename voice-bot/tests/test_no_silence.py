"""The 22 Dec 2026 phone test: silence after an answer, seven seconds before the greeting, slow
turns and two goodbyes. Each test here is one of those, against the real services where it matters.
"""

import asyncio
import json
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from aiohttp import WSMsgType, web
from pipecat.processors.aggregators.llm_context import LLMContext

import app.services as services
from app.conversation import Conversation, says_goodbye
from app.services import BackgroundSarvamSTT, FastClaudeLLM, make_llm, sarvam_keyterms


# ---- Claude: no hidden thinking, and a reply without words is noticed ------------------------------
def event(kind: str, payload: dict) -> bytes:
    return f"event: {kind}\ndata: {json.dumps({'type': kind, **payload})}\n\n".encode()


class ClaudeStandIn:
    """Streams one reply: hidden thinking only (what ended in silence), or words."""

    def __init__(self, blocks):
        self.blocks, self.bodies = blocks, []

    async def handle(self, request: web.Request):
        self.bodies.append(await request.json())
        response = web.StreamResponse(headers={"content-type": "text/event-stream"})
        await response.prepare(request)
        usage = {"input_tokens": 8, "output_tokens": 1}
        await response.write(event("message_start", {"message": {"id": "m", "type": "message", "role": "assistant", "content": [], "model": "claude-haiku-5-5", "stop_reason": None, "stop_sequence": None, "usage": usage}}))
        for index, (kind, value) in enumerate(self.blocks):
            if kind == "thinking":
                start, delta = {"type": "thinking", "thinking": "", "signature": ""}, {"type": "signature_delta", "signature": "s"}
            elif kind == "tool":
                start, delta = {"type": "tool_use", "id": "t1", "name": value, "input": {}}, {"type": "input_json_delta", "partial_json": "{}"}
            else:
                start, delta = {"type": "text", "text": ""}, {"type": "text_delta", "text": value}
            await response.write(event("content_block_start", {"index": index, "content_block": start}))
            await response.write(event("content_block_delta", {"index": index, "delta": delta}))
            await response.write(event("content_block_stop", {"index": index}))
        stop = "tool_use" if any(kind == "tool" for kind, _ in self.blocks) else "max_tokens" if all(kind == "thinking" for kind, _ in self.blocks) else "end_turn"
        await response.write(event("message_delta", {"delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"input_tokens": 0, "output_tokens": 300}}))
        await response.write(event("message_stop", {}))
        return response

    async def __aenter__(self):
        app = web.Application()
        app.router.add_route("*", "/{tail:.*}", self.handle)
        self.runner = web.AppRunner(app)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.base = f"http://127.0.0.1:{site._server.sockets[0].getsockname()[1]}"
        return self

    async def __aexit__(self, *exc):
        await self.runner.cleanup()


async def one_reply(blocks, *, status_error: bool = False):
    async with ClaudeStandIn(blocks) as server:
        base = "http://127.0.0.1:9" if status_error else server.base
        llm = FastClaudeLLM(api_key="test", base_url=base, settings=FastClaudeLLM.Settings(model="claude-haiku-5-5"), first_reply_timeout=2.0)
        llm.push_error_frame = AsyncMock()
        empty = AsyncMock()
        llm.on_empty_reply = empty
        for name in ("start_ttfb_metrics", "stop_ttfb_metrics", "stop_ttfat_metrics", "start_processing_metrics", "stop_processing_metrics", "start_llm_usage_metrics"):
            setattr(llm, name, AsyncMock())

        async def push(frame, *args, **kwargs):  # what ReplyWords.push_frame does, without a pipeline
            llm._note_reply(frame)

        llm.push_frame = push
        with patch.object(services.AnthropicLLMService, "run_function_calls", AsyncMock()):  # needs a pipeline
            await llm._process_context(LLMContext(messages=[{"role": "user", "content": "for MBA."}]))
        assert bool(llm.push_error_frame.await_count) == status_error, llm.push_error_frame.await_args_list
        return empty.await_count, server.bodies


def test_a_reply_that_was_only_hidden_thinking_is_reported_as_empty():
    count, _ = asyncio.run(one_reply([("thinking", "")]))
    assert count == 1


def test_a_reply_with_words_or_a_tool_call_is_not_empty():
    assert asyncio.run(one_reply([("text", "Great, an MBA.")]))[0] == 0
    assert asyncio.run(one_reply([("tool", "end_call")]))[0] == 0


def test_a_failed_reply_is_reported_once_as_a_failure_not_also_as_empty():
    assert asyncio.run(one_reply([], status_error=True))[0] == 0


@pytest.mark.parametrize(("model", "thinking"), [("claude-haiku-5-5", "disabled"), ("claude-sonnet-5-5", "between_tools")])
def test_each_claude_model_is_told_not_to_think_in_the_way_it_accepts(model, thinking):
    async def run():
        async with ClaudeStandIn([("text", "Hello.")]) as server:
            llm = make_llm({"provider": "claude", "model": model}, {"claude": "test"}, "Be brief.")
            llm._client = llm._client.with_options(base_url=server.base)
            llm.push_frame = AsyncMock()
            llm.push_error = AsyncMock()
            await llm._process_context(LLMContext(messages=[{"role": "user", "content": "Hi"}]))
            return server.bodies

    bodies = asyncio.run(run())
    assert bodies[0]["thinking"] == {"type": thinking}
    assert "temperature" not in bodies[0]


# ---- The conversation: an empty reply is tried again, silence is noticed, one goodbye --------------
def conversation(**bot):
    lines = {"checkIn": "Hello, can you hear me?", "problem": "Sorry.", "repeat": "Again?", "fillers": ["One moment."]}
    claim = {
        "sessionId": "s", "kind": "CALL", "knowledge": [], "audio": {},
        "bot": {"languages": ["en"], "startLanguage": "en", "lines": {"en": lines, "hi": lines}, "fields": [], "fixedSteps": {"before": [], "after": []}, "closingLine": "Our counsellor will speak with you at the time we noted.", **bot},
    }
    talk = Conversation(claim, sample_rate=8000)
    talk.mouth = SimpleNamespace(say=AsyncMock(), play_recorded=AsyncMock(return_value=True), end_call=AsyncMock())
    return talk


def said(talk):
    return [call.args[0] for call in talk.mouth.say.await_args_list]


@pytest.mark.asyncio
async def test_an_empty_reply_is_answered_again_at_once_then_with_a_holding_line_then_a_callback():
    talk = conversation()
    assert await talk.ai_failed("empty_reply", False, hold=False) is True
    talk.mouth.play_recorded.assert_not_awaited()  # the first retry is silent and immediate
    assert await talk.ai_failed("empty_reply", False) is True
    talk.mouth.play_recorded.assert_awaited_once()
    assert await talk.ai_failed("empty_reply", False) is False
    assert talk.outcome == "callback"


@pytest.mark.parametrize("text", [
    "Understood, no callback is needed. Thank you for your time, and have a good day.",
    "Goodbye!", "ठीक है, धन्यवाद। आपका दिन शुभ हो।", "Theek hai, namaste.",
])
def test_recognises_a_goodbye(text):
    assert says_goodbye(text)


@pytest.mark.parametrize("text", ["Thank you. Which course are you interested in?", "Sure, I have noted Tuesday.", "", "धन्यवाद। आप कौन सा course करना चाहते हैं?"])
def test_a_thank_you_in_the_middle_is_not_a_goodbye(text):
    assert not says_goodbye(text)


async def end_call(talk):
    await talk._tool_end_call(SimpleNamespace(arguments={"outcome": "other"}, result_callback=AsyncMock()))


@pytest.mark.asyncio
async def test_the_closing_line_is_skipped_when_the_bot_already_said_goodbye():
    talk = conversation()
    talk.reply_text = "Understood, no callback is needed. Thank you for your time, and have a good day."
    await end_call(talk)
    assert said(talk) == []
    talk.mouth.end_call.assert_awaited_once()


@pytest.mark.asyncio
async def test_the_closing_line_still_plays_otherwise():
    talk = conversation()
    talk.reply_text = "Great, I have noted Tuesday at five."
    await end_call(talk)
    assert said(talk) == ["Our counsellor will speak with you at the time we noted."]


@pytest.mark.asyncio
async def test_fixed_steps_after_the_goodbye_are_still_followed_by_the_closing_line():
    talk = conversation(fixedSteps={"before": [], "after": [{"id": "a", "kind": "say", "text": "This call was recorded."}]})
    talk.reply_text = "Thank you for your time. Goodbye."
    await end_call(talk)
    assert said(talk) == ["This call was recorded.", "Our counsellor will speak with you at the time we noted."]


# ---- Sarvam: the greeting doesn't wait for it, and nothing said meanwhile is lost ------------------
class SarvamStandIn:
    """Accepts the realtime connection after `delay`, and keeps what it's sent, in order."""

    def __init__(self, delay: float):
        self.delay, self.received, self.query = delay, [], {}

    async def handle(self, request: web.Request):
        self.query = dict(request.query)
        await asyncio.sleep(self.delay)
        socket = web.WebSocketResponse()
        await socket.prepare(request)
        async for message in socket:
            if message.type == WSMsgType.TEXT:
                self.received.append(json.loads(message.data))
        return socket

    __aenter__ = ClaudeStandIn.__aenter__
    __aexit__ = ClaudeStandIn.__aexit__


async def sarvam_against(server, **kwargs):
    stt = BackgroundSarvamSTT(api_key="k", base_url=server.base.replace("http", "ws") + "/ws", endpointing="manual", sample_rate=8000,
                              settings=BackgroundSarvamSTT.Settings(model="saaras:v4", language_code="auto", mode="codemix"), **kwargs)
    stt._sample_rate = 8000
    stt.create_task = lambda coroutine, name=None: asyncio.create_task(coroutine)

    async def cancel(task, timeout=None):
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    stt.cancel_task = cancel
    stt.push_error = AsyncMock()
    stt._create_keepalive_task = lambda: None
    stt._cancel_keepalive_task = AsyncMock()
    return stt


def test_connecting_to_sarvam_does_not_hold_up_the_call_and_early_speech_is_kept_in_order():
    async def run():
        async with SarvamStandIn(0.8) as server:
            stt = await sarvam_against(server, keyterms=["MBA", "Online Manipal"])
            started = time.monotonic()
            await stt._connect()
            waited = time.monotonic() - started
            # Said while still connecting: the start, some audio, the end.
            await stt._send_json({"event": "speech_start"})
            async for _ in stt.run_stt(b"\x01\x00" * 1600):
                pass
            await stt._flush_audio_buffer()
            await stt._send_json({"event": "speech_end"})
            for _ in range(60):
                if len(server.received) >= 3 and server.received[-1]["event"] == "speech_end":
                    break
                await asyncio.sleep(0.05)
            await stt._disconnect()
            return waited, [item["event"] for item in server.received], server.query

    waited, events, query = asyncio.run(run())
    assert waited < 0.2, f"the pipeline waited {waited:.1f}s for Sarvam"
    kept = [name for name in events if name != "end"]
    assert kept[0] == "speech_start" and kept[-1] == "speech_end" and "audio_input" in kept[1:-1]
    assert json.loads(query["keyterms"]) == ["MBA", "Online Manipal"]


def test_sarvam_that_never_answers_gives_up_and_says_so(monkeypatch):
    monkeypatch.setattr(services, "SARVAM_CONNECT_TIMEOUT_SECONDS", 0.3)

    async def run():
        async with SarvamStandIn(5) as server:
            stt = await sarvam_against(server)
            await stt._connect()
            await asyncio.sleep(0.6)
            result = stt.push_error.await_count, await stt._send_json({"event": "speech_start"})
            await stt._disconnect()
            return result

    errors, sent = asyncio.run(run())
    assert errors == 1  # one error: the switcher moves to Whisper
    assert sent is False


def test_key_terms_are_names_and_courses_within_sarvams_limits():
    bot = {"botName": "Intent Check", "caller": {"details": {"lead.name": "Asha Rao", "lead.firstName": "Asha"}},
           "fields": [{"options": ["MBA", "MBA", "x" * 80, "Yes", "No"] + [f"Course {n}" for n in range(70)]}]}
    terms = sarvam_keyterms(bot)
    assert terms[:3] == ["Asha Rao", "Asha", "MBA"]
    assert len(terms) <= 50 and all(len(term) <= 64 for term in terms)
    assert "Yes" not in terms and "No" not in terms  # never nudge an unclear word towards an answer


# ---- The recognition comparison tool (run by hand) --------------------------------------------------
def test_the_comparison_tool_sends_what_a_call_sends(monkeypatch, tmp_path):
    import wave

    import numpy as np

    import app.compare_stt as tool

    tone = (np.sin(np.arange(16000) / 5) * 8000).astype(np.int16)
    clip = np.concatenate([np.zeros(8000, np.int16), tone, np.zeros(8000, np.int16)])
    path = tmp_path / "yes.wav"
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1), handle.setsampwidth(2), handle.setframerate(16000)
        handle.writeframes(clip.tobytes())
    samples = tool.phone_audio(path)
    assert abs(len(samples) - 16000) < 50  # two seconds at 8 kHz
    first, last = tool.speech_bounds(samples)
    assert abs(first / 8000 - 0.5) < 0.05 and abs(last / 8000 - 1.5) < 0.05

    class Final(SarvamStandIn):
        async def handle(self, request):
            socket = web.WebSocketResponse()
            await socket.prepare(request)
            self.query = dict(request.query)
            async for message in socket:
                item = json.loads(message.data)
                self.received.append(item["event"])
                if item["event"] == "speech_end":
                    await socket.send_json({"event": "transcript.final", "text": "Yes."})
            return socket

    async def run(setting):
        async with Final(0) as server:
            monkeypatch.setattr(tool, "URL", server.base.replace("http", "ws") + "/ws")
            monkeypatch.setattr(tool, "CHUNK_SECONDS", 0.1)
            return await tool.transcribe("k", samples, setting, ["MBA"]), server.received, server.query

    heard, events, query = asyncio.run(run(tool.SETTINGS["now: guess language"]))
    assert heard == "Yes." and query["language_code"] == "auto" and json.loads(query["keyterms"]) == ["MBA"]
    assert events.index("speech_start") >= 7  # as in a call: told only once the word is under way
    _, early, _ = asyncio.run(run(tool.SETTINGS["English, start sent early"]))
    assert early.index("speech_start") == 0
