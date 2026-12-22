"""One conversation, start to end: builds the pipeline from what the CRM handed over when the
session was claimed, runs it, and reports back.

    transport in → Whisper or Sarvam → LanguageFollower → user turns (VAD + Smart Turn v3) → ScriptGate
    → Groq/Claude switcher → Mouth → Google/Azure voice → transport out → assistant turns

Every provider fails fast (services.py). A failed reply is answered again by the other AI, or
after a short "one moment"; three failures in one reply end the call politely with a callback.
Speech that couldn't be transcribed makes the bot ask the caller to repeat.
"""

import asyncio
import time
from typing import Any

from fastapi import WebSocket
from loguru import logger
from pipecat.audio.turn.smart_turn.base_smart_turn import SmartTurnParams
from pipecat.audio.turn.smart_turn.local_smart_turn_v3 import LocalSmartTurnAnalyzerV3
from pipecat.audio.vad.silero import SileroVADAnalyzer
from pipecat.audio.vad.vad_analyzer import VADParams
from pipecat.frames.frames import LLMRunFrame, ManuallySwitchServiceFrame, OutputTransportMessageUrgentFrame
from pipecat.pipeline.pipeline import Pipeline
from pipecat.pipeline.service_switcher import ServiceSwitcher
from pipecat.pipeline.worker import PipelineParams, PipelineWorker
from pipecat.processors.aggregators.llm_context import LLMContext
from pipecat.processors.aggregators.llm_response_universal import LLMContextAggregatorPair, LLMUserAggregatorParams
from pipecat.serializers.base_serializer import FrameSerializer
from pipecat.services.anthropic.llm import AnthropicLLMService
from pipecat.transports.websocket.fastapi import FastAPIWebsocketParams, FastAPIWebsocketTransport
from pipecat.turns.user_stop import TurnAnalyzerUserTurnStopStrategy
from pipecat.turns.user_turn_strategies import UserTurnStrategies
from pipecat.workers.runner import WorkerRunner

from .conversation import Conversation
from .crm import CrmClient
from .processors import LanguageFollower, Mouth, ScriptGate, TurnObserver
from .prompt import build_system_prompt
from .services import make_llms, make_stt, make_tts, voice_settings, whisper_prompt

USAGE_FLUSH_SECONDS = 30
# When the AI failed and there's no other AI to switch to, how long the bot waits after its
# "one moment" before trying the reply again.
RETRY_AFTER_SECONDS = 1.5
VAD_STOP_SECONDS = 0.2
# When Smart Turn thinks the caller hasn't finished, the longest it waits through silence before
# answering anyway. Pipecat's default is 3 s, which is long dead air on a phone call; the bot can
# be interrupted if it starts too soon. 1.5 s until the 22 Dec phone test, where it was heard as slow.
UNSURE_TURN_WAIT_SECONDS = 0.8
# How long to wait for the words of a finished turn when speech-to-text returns nothing, before the
# bot asks the caller to repeat. Pipecat's default is 5 s. Sarvam and Whisper normally take under 1 s.
NO_WORDS_WAIT_SECONDS = 2.0
# The caller has finished and the answer still hasn't been heard: whatever went wrong, try again rather
# than stay silent. Longer than a slow first reply plus a switch to the other AI.
NO_ANSWER_SECONDS = 7.0


class UsageReporter:
    """Claude usage goes to the CRM at once (the budget cap, decision 29); the rest is added up per
    provider, kind (chat, speech-to-text, voice) and model, and sent every 30 seconds and at the
    end. The CRM counts each against its free daily or monthly limit."""

    def __init__(self, crm: CrmClient, session_id: str, on_claude_cap: Any):
        self._crm = crm
        self._session_id = session_id
        self._on_claude_cap = on_claude_cap
        self._totals: dict[tuple[str, str, str], dict[str, float]] = {}
        self._tasks: set[asyncio.Task] = set()

    def add(self, usage: dict[str, Any]):
        if usage["provider"] == "claude":
            task = asyncio.create_task(self._send_claude(usage))
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)
            return
        key = (usage["provider"], str(usage.get("kind") or ""), str(usage.get("model") or ""))
        totals = self._totals.setdefault(key, {})
        for name, value in usage.items():
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                totals[name] = totals.get(name, 0) + value

    async def _send_claude(self, usage: dict[str, Any]):
        result = await self._crm.usage(self._session_id, {"requests": 1, **usage})
        if result and result.get("claudeCapReached"):
            await self._on_claude_cap()

    async def flush(self):
        totals, self._totals = self._totals, {}
        for (provider, kind, model), values in totals.items():
            payload: dict[str, Any] = {"provider": provider, **{name: (round(value, 2) if name == "audioSeconds" else int(value)) for name, value in values.items()}}
            if kind:
                payload["kind"] = kind
            if model:
                payload["model"] = model
            await self._crm.usage(self._session_id, payload)

    async def close(self):
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        await self.flush()


def warm_up():
    """Loads the speech models once when the service starts, so the first caller doesn't wait for them."""
    LocalSmartTurnAnalyzerV3(params=SmartTurnParams(stop_secs=UNSURE_TURN_WAIT_SECONDS))
    SileroVADAnalyzer(params=VADParams(stop_secs=VAD_STOP_SECONDS))


async def run_conversation(websocket: WebSocket, claim: dict[str, Any], *, crm: CrmClient, serializer: FrameSerializer, input_rate: int, answered_at: float | None = None):
    bot = claim["bot"]
    keys = claim.get("keys") or {}
    output_rate = int(bot.get("sampleRate") or 24000)
    conversation = Conversation(claim, sample_rate=output_rate)
    is_test = claim.get("kind") == "TEST"
    error_message: str | None = None

    transport = FastAPIWebsocketTransport(
        websocket,
        FastAPIWebsocketParams(
            audio_in_enabled=True, audio_out_enabled=True, add_wav_header=False, serializer=serializer,
            allowed_origins=[], session_timeout=int(bot.get("maxCallMinutes", 8)) * 60 + 120,
        ),
    )
    if is_test:
        async def notify(message: dict[str, Any]):
            await transport.output().queue_frame(OutputTransportMessageUrgentFrame(message=message))
        conversation.notify = notify
    else:
        async def request_transfer(request: dict[str, Any]):
            return await crm.transfer(conversation.session_id, request)

        def handed_over():
            # Plivo now runs the call for the person being rung; ending the pipeline mustn't hang it up.
            if hasattr(serializer, "_hangup_attempted"):
                serializer._hangup_attempted = True

        conversation.request_transfer = request_transfer
        conversation.handed_over = handed_over

    llm, labels = make_llms(bot["ai"], keys, build_system_prompt(bot, conversation.language.current))
    conversation.ai_label = labels[llm.active_llm]
    conversation.classify_llm = llm
    stt = make_stt(bot, keys, prompt=whisper_prompt(bot), current_language=lambda: conversation.language.current, on_failure=conversation.stt_failed)
    conversation.stt_label = "Sarvam" if bot.get("stt") == "sarvam" and keys.get("sarvam") else "Groq Whisper"
    tts = make_tts(bot, keys, conversation.language.current, output_rate)

    context = LLMContext(tools=conversation.tools())
    conversation.context = context
    user_turns, assistant_turns = LLMContextAggregatorPair(
        context,
        user_params=LLMUserAggregatorParams(
            vad_analyzer=SileroVADAnalyzer(params=VADParams(stop_secs=VAD_STOP_SECONDS)),
            user_turn_strategies=UserTurnStrategies(stop=[TurnAnalyzerUserTurnStopStrategy(
                turn_analyzer=LocalSmartTurnAnalyzerV3(params=SmartTurnParams(stop_secs=UNSURE_TURN_WAIT_SECONDS)),
            )]),
            user_turn_stop_timeout=NO_WORDS_WAIT_SECONDS,
            user_idle_timeout=float(bot.get("silenceSeconds", 8)),
        ),
    )
    gate = ScriptGate(conversation)
    mouth = Mouth(conversation, output_rate)
    conversation.mouth = mouth

    async def on_language_change(language: str):
        await gate.set_language(language)
        voice = bot["voices"][language]
        await mouth.set_voice(voice_settings(voice["provider"], voice["voice"], language))

    follower = LanguageFollower(conversation, on_language_change)

    pipeline = Pipeline([transport.input(), stt, follower, user_turns, gate, llm, mouth, tts, transport.output(), assistant_turns])

    cap_switch = {"pending": False}

    async def on_claude_cap():
        groq = next((service for service in llm.llms if not isinstance(service, AnthropicLLMService)), None)
        if groq and isinstance(llm.active_llm, AnthropicLLMService):
            cap_switch["pending"] = True
            await worker.queue_frame(ManuallySwitchServiceFrame(service=groq))

    usage = UsageReporter(crm, conversation.session_id, on_claude_cap)
    turn_observer = TurnObserver(conversation, lambda item: usage.add(item), vad_stop_seconds=VAD_STOP_SECONDS)
    mouth.on_recorded_answer_start = turn_observer.recorded_answer_started
    worker = PipelineWorker(
        pipeline,
        params=PipelineParams(audio_in_sample_rate=input_rate, audio_out_sample_rate=output_rate, enable_metrics=True, enable_usage_metrics=True),
        observers=[turn_observer],
        enable_rtvi=False,
        idle_timeout_secs=180,
    )

    @llm.strategy.event_handler("on_service_switched")
    async def on_service_switched(strategy, service):
        conversation.ai_label = labels.get(service, conversation.ai_label)
        by_cap = cap_switch["pending"]
        cap_switch["pending"] = False
        await conversation.add_event("ai_switched", to=conversation.ai_label, reason="budget" if by_cap else "error")

    failure_tasks: set[asyncio.Task] = set()

    def spawn(coroutine):
        task = asyncio.create_task(coroutine)
        failure_tasks.add(task)
        task.add_done_callback(failure_tasks.discard)

    async def answer_again(reason: str, switched: bool, hold: bool = True):
        if not await conversation.ai_failed(reason, switched, hold=hold):
            return
        if not switched and hold:
            await asyncio.sleep(RETRY_AFTER_SECONDS)
        if not conversation.ending:
            await worker.queue_frame(LLMRunFrame())  # the failed turn is answered again

    async def on_ai_failure(reason: str, switched: bool):
        # Not awaited inside the switcher: the "one moment" and the wait mustn't hold up frames.
        spawn(answer_again(reason, switched))

    llm.strategy.on_failure = on_ai_failure

    async def on_empty_reply():
        # The first time, answered again at once and unheard; after that with a "one moment".
        spawn(answer_again("empty_reply", False, hold=conversation.ai_failures_this_turn > 0))

    for service in llm.llms:
        service.reply_words_listener = conversation.set_reply_words
        service.reply_text_listener = conversation.add_reply_text
        service.on_empty_reply = on_empty_reply

    # Whatever the cause, an answer that never comes is noticed (the check-in only starts counting
    # after the bot has spoken, so it can't).
    waiting: dict[str, asyncio.Task | None] = {"answer": None}

    def stop_waiting():
        if waiting["answer"]:
            waiting["answer"].cancel()
            waiting["answer"] = None

    async def no_answer():
        await asyncio.sleep(NO_ANSWER_SECONDS)
        waiting["answer"] = None
        if not conversation.ending:
            spawn(answer_again("no_answer", False))

    turn_observer.on_answer_heard = stop_waiting
    turn_observer.on_caller_speaking = stop_waiting

    if isinstance(stt, ServiceSwitcher):
        async def on_stt_failure(reason: str, switched: bool):
            if switched:
                conversation.stt_label = "Groq Whisper"
                await conversation.add_event("stt_switched", to="Groq Whisper", reason=reason)
            else:
                await conversation.stt_failed(reason)

        stt.strategy.on_failure = on_stt_failure

    for service in llm.llms:
        if isinstance(service, AnthropicLLMService):
            # Anthropic reports a slow first token as an event, not an error; treat it as one.
            @service.event_handler("on_completion_timeout")
            async def on_timeout(failed_service):
                await failed_service.push_error(error_msg="Claude didn't start replying in time")

    @transport.event_handler("on_client_connected")
    async def on_connected(_transport, _client):
        startup = {"startupMs": round((time.monotonic() - answered_at) * 1000)} if answered_at else {}
        await conversation.add_event("connected", ai=conversation.ai_label, stt=conversation.stt_label, voice=bot["voices"][conversation.language.current]["voice"], paid_voice=bool(bot.get("voicePaid")), **startup)
        await conversation.start()

    @transport.event_handler("on_client_disconnected")
    async def on_disconnected(_transport, _client):
        if not conversation.outcome:
            conversation.outcome = "hung_up"
        await worker.cancel(reason="caller hung up")

    @user_turns.event_handler("on_user_turn_stopped")
    async def on_user_turn(_aggregator, _strategy, message):
        await conversation.add_transcript("caller", getattr(message, "content", "") or "", conversation.language.last_detected)
        stop_waiting()
        if not conversation.ending:
            waiting["answer"] = asyncio.create_task(no_answer())

    @assistant_turns.event_handler("on_assistant_turn_stopped")
    async def on_bot_turn(_aggregator, message):
        content = getattr(message, "content", "") or ""
        if content.strip():
            conversation.reply_done()
        await conversation.add_transcript("bot", content, conversation.language.current, bool(getattr(message, "interrupted", False)))

    @user_turns.event_handler("on_user_turn_idle")
    async def on_idle(_aggregator):
        if conversation.ending:
            return
        conversation.silence_count += 1
        if conversation.silence_count <= 2:
            await conversation.say_line("checkIn")
        else:
            await conversation.finish("no_response", say_closing=False, line="silenceGoodbye")

    async def time_limit():
        await asyncio.sleep(int(bot.get("maxCallMinutes", 8)) * 60)
        if not conversation.ending:
            await conversation.add_event("time_limit")
            await conversation.finish("other", say_closing=False, line="timeUp")

    async def flush_usage():
        while True:
            await asyncio.sleep(USAGE_FLUSH_SECONDS)
            await usage.flush()

    background = [asyncio.create_task(time_limit()), asyncio.create_task(flush_usage())]
    runner = WorkerRunner(handle_sigint=False)
    try:
        await runner.add_workers(worker)
        await runner.run()
    except Exception as error:  # report what went wrong rather than losing the conversation
        logger.exception(f"Conversation {conversation.session_id} failed")
        error_message = f"{type(error).__name__}: {error}"[:500]
    finally:
        stop_waiting()
        for task in [*background, *failure_tasks]:
            task.cancel()
        await usage.close()
        status = "FAILED" if error_message else "ENDED"
        if not await crm.end(conversation.session_id, conversation.report(status, error_message)):
            logger.error(f"Conversation {conversation.session_id} ended, but the CRM didn't take the report")
