"""The providers a conversation uses: Groq Whisper or Sarvam to hear (decision 36), Groq or Claude
to talk (with instant failover, decision 28), and Google or Azure to speak (decision 7, 33).

Every provider fails fast (review 22 Dec 2026): the SDKs' own retries are off, because they
honour "try again in N seconds" for up to two minutes, and a reply that hasn't started within a
few seconds counts as failed. A failure then switches to the other provider at once, or the bot
tells the caller, so a refused or slow request never becomes dead air.
"""

import asyncio
import base64
import json
import re
from typing import Any, Awaitable, Callable

import openai
from anthropic import AsyncAnthropic

from google.api_core.client_options import ClientOptions
from google.cloud import texttospeech_v1
from loguru import logger
from pipecat.frames.frames import ErrorFrame, FunctionCallsStartedFrame, LLMFullResponseStartFrame, LLMTextFrame, TranscriptionFrame
from pipecat.pipeline.llm_switcher import LLMSwitcher
from pipecat.pipeline.service_switcher import ServiceSwitcher, ServiceSwitcherStrategyManual
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.anthropic.llm import AnthropicLLMService
from pipecat.services.azure.tts import AzureTTSService
from pipecat.services.google.tts import GoogleTTSService
from pipecat.services.groq.llm import GroqLLMService
from pipecat.services.groq.stt import GroqSTTService
from pipecat.services.sarvam.stt import SarvamRealtimeSTTService
from pipecat.utils.time import time_now_iso8601

LOCALES = {"hi": "hi-IN", "en": "en-IN"}
WHISPER_MODEL = "whisper-large-v3"
WHISPER_LANGUAGES = {"hindi": "hi", "english": "en"}
# A ceiling, not a target: the prompt keeps replies to a sentence or two. Hindi in Devanagari takes
# several times as many tokens as English, and a reply cut off here can lose its tool call.
REPLY_MAX_TOKENS = 500
# Claude thinks before replying unless told not to: up to a second of silence, and on the 22 Dec test
# call it used the whole reply allowance, so the caller heard nothing. Each model has its own way of
# turning it off and refuses the other's ("disabled" is a 400 on Sonnet 5.5, "between_tools" on Haiku).
# Pipecat 1.12 only does this for Sonnet, and sends "disabled".
CLAUDE_NO_THINKING = {"claude-haiku-5-5": "disabled", "claude-sonnet-5-5": "between_tools"}
# How long the AI may take to start replying before the turn counts as failed and the other AI
# answers. Groq and Claude normally start within a second.
FIRST_REPLY_TIMEOUT_SECONDS = 3.5
# How long one Whisper transcription may take before the caller is asked to repeat.
STT_TIMEOUT_SECONDS = 6.0
SARVAM_MODEL = "saaras:v4"
# Sarvam's realtime endpoint detects the language with "auto"; it refuses "unknown" (the batch API's
# value, and Pipecat's default), which dropped every Sarvam session on the 22 Dec test call.
SARVAM_LANGUAGE = "auto"
# Connecting took 3 s on the 22 Dec test call. Past this, Whisper takes over.
SARVAM_CONNECT_TIMEOUT_SECONDS = 5.0
# Sarvam's own limits for key terms (saaras:v4).
SARVAM_MAX_KEYTERMS = 50
SARVAM_MAX_KEYTERM_LENGTH = 64

FailureCallback = Callable[[str], Awaitable[None]]


def failure_reason(error: BaseException | str | None) -> str:
    """A short, stable reason for the call record: rate_limited, timeout, auth or error."""
    if isinstance(error, (openai.RateLimitError,)) or "429" in str(error) or "rate limit" in str(error).lower() or "rate_limit" in str(error).lower():
        return "rate_limited"
    if isinstance(error, (asyncio.TimeoutError, TimeoutError, openai.APITimeoutError)) or "timeout" in str(error).lower() or "in time" in str(error).lower():
        return "timeout"
    if isinstance(error, (openai.AuthenticationError, openai.PermissionDeniedError)) or "401" in str(error) or "403" in str(error):
        return "auth"
    return "error"


class ReplyWords:
    """Follows the words of the reply being generated.

    `reply_words_listener` hears whether it has spoken any yet, set from the AI's own task before it
    runs a tool, so a tool can tell whether the caller already heard something
    (Conversation.reply_has_words). `reply_text_listener` gets the words themselves.
    `on_empty_reply` runs when a reply finished normally with neither words nor a tool call: without
    it the caller would simply hear nothing (22 Dec test call). A failed reply is reported through
    the error path instead, and an interrupted one isn't a problem, so neither counts as empty."""

    reply_words_listener: Callable[[bool], None] | None = None
    reply_text_listener: Callable[[str], None] | None = None
    on_empty_reply: Callable[[], Awaitable[None]] | None = None
    _reply_said_or_did_something = False
    _reply_failed = False

    def _note_reply(self, frame):
        if isinstance(frame, LLMFullResponseStartFrame):
            self._reply_said_or_did_something = False
            if self.reply_words_listener:
                self.reply_words_listener(False)
        elif isinstance(frame, LLMTextFrame) and (frame.text or "").strip():
            self._reply_said_or_did_something = True
            if self.reply_words_listener:
                self.reply_words_listener(True)
        elif isinstance(frame, FunctionCallsStartedFrame):
            self._reply_said_or_did_something = True
        if isinstance(frame, LLMTextFrame) and self.reply_text_listener:
            self.reply_text_listener(frame.text or "")

    async def push_frame(self, frame, direction: FrameDirection = FrameDirection.DOWNSTREAM):
        self._note_reply(frame)
        await super().push_frame(frame, direction)

    async def run_function_calls(self, function_calls):
        if function_calls:
            self._reply_said_or_did_something = True
        await super().run_function_calls(function_calls)

    async def push_error(self, *args, **kwargs):
        self._reply_failed = True
        await super().push_error(*args, **kwargs)

    async def _start_reply(self, request: Awaitable[Any], timeout: float):
        """The request that starts a reply. A failure here is reported by the service itself, or for a
        timeout by its event, possibly after _process_context has returned."""
        try:
            return await asyncio.wait_for(request, timeout=timeout)
        except BaseException:
            self._reply_failed = True
            raise

    async def _process_context(self, context):
        self._reply_failed = False
        self._reply_said_or_did_something = False
        await super()._process_context(context)  # an interruption leaves here as CancelledError
        if not self._reply_failed and not self._reply_said_or_did_something and self.on_empty_reply:
            logger.warning(f"{self}: the reply had no words and no tool call")
            await self.on_empty_reply()


class FastGroqLLM(ReplyWords, GroqLLMService):
    """Groq without the SDK's hidden retries, and with a limit on how long the reply may take to start."""

    def __init__(self, *, first_reply_timeout: float = FIRST_REPLY_TIMEOUT_SECONDS, **kwargs):
        super().__init__(**kwargs)
        self._client = self._client.with_options(max_retries=0)
        self._first_reply_timeout = first_reply_timeout

    async def get_chat_completions(self, context):
        return await self._start_reply(super().get_chat_completions(context), self._first_reply_timeout)


class FastClaudeLLM(ReplyWords, AnthropicLLMService):
    """Claude without the SDK's hidden retries, and with a limit on how long the reply may take to start."""

    def __init__(self, *, api_key: str, base_url: str | None = None, first_reply_timeout: float = FIRST_REPLY_TIMEOUT_SECONDS, **kwargs):
        client = AsyncAnthropic(api_key=api_key, base_url=base_url, max_retries=0)
        super().__init__(api_key=api_key, client=client, **kwargs)
        self._first_reply_timeout = first_reply_timeout

    async def _create_message_stream(self, api_call, params):
        return await self._start_reply(super()._create_message_stream(api_call, params), self._first_reply_timeout)


class GroqWhisperSTT(GroqSTTService):
    """Groq Whisper that detects Hindi or English per utterance (decision 16).

    One request per utterance, no SDK retries: when Whisper is refused or slow, `on_failure` runs
    (the bot asks the caller to repeat) instead of the caller waiting. Short Hindi that Whisper
    labels as Urdu is kept as heard; the AI reads it either way.
    """

    def __init__(self, *, api_key: str, prompt: str | None, current_language: Callable[[], str], request_timeout: float = STT_TIMEOUT_SECONDS, on_failure: FailureCallback | None = None, **kwargs):
        super().__init__(api_key=api_key, settings=GroqSTTService.Settings(model=WHISPER_MODEL, prompt=prompt, temperature=0.0), **kwargs)
        self._client = self._client.with_options(max_retries=0, timeout=request_timeout)
        self._current_language = current_language
        self._word_prompt = prompt
        self._on_failure = on_failure

    async def _transcribe(self, audio: bytes):
        request = {"file": ("audio.wav", audio, "audio/wav"), "model": WHISPER_MODEL, "response_format": "verbose_json", "temperature": 0.0}
        if self._word_prompt:
            request["prompt"] = self._word_prompt
        return await self._client.audio.transcriptions.create(**request)

    async def run_stt(self, audio: bytes):
        try:
            await self.start_processing_metrics()
            response = await self._transcribe(audio)
            await self.stop_processing_metrics()
        except Exception as error:
            reason = failure_reason(error)
            logger.warning(f"Whisper failed ({reason}): {error}")
            if self._on_failure:
                await self._on_failure(reason)
            return
        text = (response.text or "").strip()
        if text:
            await self._handle_transcription(text, True, self._settings.language)
            yield TranscriptionFrame(text, self._user_id, time_now_iso8601(), result=response)


class BackgroundSarvamSTT(SarvamRealtimeSTTService):
    """Sarvam's realtime speech-to-text, connecting while the bot is already greeting the caller.

    Pipecat connects before the pipeline starts, so the greeting waited for it. Here the connection is
    made in the background and everything meant for Sarvam meanwhile (audio, start and end of speech)
    is held and sent in the same order once it's open. `keyterms` are words to expect."""

    def __init__(self, *, keyterms: list[str] | None = None, **kwargs):
        super().__init__(**kwargs)
        self._keyterms = keyterms or []
        self._connecting: asyncio.Task | None = None
        self._holding = False
        self._held: list[dict[str, Any]] = []

    def _query_params(self) -> dict[str, Any]:
        params = super()._query_params()
        if self._keyterms:
            params["keyterms"] = json.dumps(self._keyterms, ensure_ascii=False)
        return params

    async def _connect(self):
        self._holding = True
        self._connecting = self.create_task(self._connect_in_background(), "sarvam_connect")

    async def _connect_in_background(self):
        try:
            await super()._connect()
            while self._held and self._socket_open():
                await self._websocket.send(json.dumps(self._held.pop(0)))
        except Exception as error:
            await self.push_error(error_msg=f"Sarvam realtime STT send failed: {error}", exception=error)
        finally:
            self._held.clear()
            self._holding = False

    async def _connect_websocket(self):
        try:
            await asyncio.wait_for(super()._connect_websocket(), timeout=SARVAM_CONNECT_TIMEOUT_SECONDS)
        except asyncio.TimeoutError as error:
            self._websocket = None
            await self.push_error(error_msg="Unable to connect to Sarvam realtime STT in time", exception=error)

    async def _disconnect(self):
        if self._connecting and not self._connecting.done():
            await self.cancel_task(self._connecting)
        self._connecting = None
        await super()._disconnect()

    def _socket_open(self) -> bool:
        return super()._is_websocket_open()

    def _is_websocket_open(self) -> bool:
        return self._holding or self._socket_open()

    async def _send_json(self, payload: dict[str, Any]) -> bool:
        if self._holding:
            self._held.append(payload)
            return True
        return await super()._send_json(payload)

    async def _send_audio_chunk(self, chunk: bytes):
        if self._holding:
            self._held.append({"event": "audio_input", "audio": base64.b64encode(chunk).decode()})
            self._audio_position_bytes += len(chunk)
            return
        await super()._send_audio_chunk(chunk)


def make_sarvam_stt(api_key: str, keyterms: list[str] | None = None):
    """Sarvam streaming speech-to-text (decision 36): built for Indian phone audio and Hindi-English
    mixing. Our own speech detection decides when the caller has finished (manual endpointing),
    so turn-taking works the same as with Whisper."""
    return BackgroundSarvamSTT(
        api_key=api_key,
        endpointing="manual",
        keyterms=keyterms,
        settings=SarvamRealtimeSTTService.Settings(model=SARVAM_MODEL, language_code=SARVAM_LANGUAGE, mode="codemix"),
    )


def make_stt(bot: dict[str, Any], keys: dict[str, Any], *, prompt: str | None, current_language: Callable[[], str], on_failure: FailureCallback | None):
    """The conversation's speech-to-text: the bot's choice, with Whisper as the fallback for Sarvam
    when a Groq key is saved (FailoverOnAnyError, like the AI)."""
    whisper = GroqWhisperSTT(api_key=keys["groq"], prompt=prompt, current_language=current_language, on_failure=on_failure) if keys.get("groq") else None
    if (bot.get("stt") or "groq-whisper") == "sarvam" and keys.get("sarvam"):
        sarvam = make_sarvam_stt(keys["sarvam"], sarvam_keyterms(bot))
        if whisper:
            return ServiceSwitcher(services=[sarvam, whisper], strategy_type=FailoverOnAnyError)
        return sarvam
    if not whisper:
        raise RuntimeError("No speech-to-text key is available for this conversation")
    return whisper


def expected_words(bot: dict[str, Any]) -> list[str]:
    """Words the speech-to-text should spell right: names, courses, the allowed answers."""
    words: list[str] = []
    details = (bot.get("caller") or {}).get("details") or {}
    for key in ("lead.name", "lead.firstName", "owner.name", "opportunity.title", "opportunity.type"):
        if details.get(key):
            words.append(str(details[key]))
    for field in bot.get("fields", []):
        words.extend(str(option) for option in field.get("options") or [])
    return list(dict.fromkeys(word for word in (re.sub(r"\s+", " ", word).strip() for word in words) if word))


def whisper_prompt(bot: dict[str, Any]) -> str:
    name = str(bot.get("botName", "")).strip()
    return ("Hindi and English phone call. " + ", ".join(dict.fromkeys([*([name] if name else []), *expected_words(bot)])))[:600]


# Never key terms: a nudge towards these could turn an unclear word into an answer nobody gave.
NOT_KEYTERMS = {"yes", "no", "true", "false", "maybe", "other", "none", "haan", "nahi", "हाँ", "नहीं"}


def sarvam_keyterms(bot: dict[str, Any]) -> list[str]:
    terms = [word for word in expected_words(bot) if word.lower() not in NOT_KEYTERMS and len(word) <= SARVAM_MAX_KEYTERM_LENGTH]
    return terms[:SARVAM_MAX_KEYTERMS]


class FailoverOnAnyError(ServiceSwitcherStrategyManual):
    """Moves to the other service on any error from the active one, not only fatal ones: a caller
    waiting on the line can't wait for a retry (decision 28). `on_failure(reason, switched)` is
    told about every failure, so the call record shows it and, when there's nothing to switch
    to, the bot can tell the caller instead of going quiet."""

    on_failure: Callable[[str, bool], Awaitable[None]] | None = None

    async def handle_error(self, error: ErrorFrame):
        failed = error.processor or self._active_service
        reason = failure_reason(error.exception or error.error)
        for candidate in self._services:
            if candidate is not failed and candidate.is_usable:
                logger.warning(f"{failed.name} failed ({reason}: {error.error}); switching to {candidate.name}")
                switched = await self._set_active_if_available(candidate)
                if self.on_failure:
                    await self.on_failure(reason, True)
                return switched
        logger.warning(f"{failed.name} failed ({reason}: {error.error}); nothing to switch to")
        if self.on_failure:
            await self.on_failure(reason, False)
        return None


def make_llm(option: dict[str, Any], keys: dict[str, Any], system_prompt: str):
    if option["provider"] == "claude":
        if not keys.get("claude"):
            return None
        return FastClaudeLLM(
            api_key=keys["claude"],
            settings=FastClaudeLLM.Settings(
                # No temperature: Claude 5.5 models refuse it ("`temperature` is deprecated for this
                # model", 400), which failed every Claude reply on the 22 Dec test call.
                model=option["model"], system_instruction=system_prompt, enable_prompt_caching=True, max_tokens=REPLY_MAX_TOKENS,
                **({"thinking": FastClaudeLLM.ThinkingConfig(type=no_thinking)} if (no_thinking := CLAUDE_NO_THINKING.get(option["model"])) else {}),
            ),
        )
    if not keys.get("groq"):
        return None
    return FastGroqLLM(
        api_key=keys["groq"],
        settings=FastGroqLLM.Settings(model=option["model"], system_instruction=system_prompt, reasoning_effort="low", max_tokens=REPLY_MAX_TOKENS, temperature=0.4),
    )


def make_llms(ai: dict[str, Any], keys: dict[str, Any], system_prompt: str) -> tuple[LLMSwitcher, dict[Any, str]]:
    """The conversation's AI, with its fallback when there is one. Returns the switcher and a
    label per service (for the transcript and reply-time reports)."""
    services: list[Any] = []
    labels: dict[Any, str] = {}
    for option in (ai.get("primary"), ai.get("fallback")):
        if not option:
            continue
        service = make_llm(option, keys, system_prompt)
        if service:
            services.append(service)
            labels[service] = option["label"]
    if not services:
        raise RuntimeError("No AI provider key is available for this conversation")
    return LLMSwitcher(llms=services, strategy_type=FailoverOnAnyError), labels


class ApiKeyGoogleTTS(GoogleTTSService):
    """Google streaming TTS (Chirp 3 HD) with an API key instead of a service account."""

    def __init__(self, *, api_key: str, **kwargs):
        self._api_key = api_key
        super().__init__(**kwargs)

    def _create_client(self, credentials, credentials_path):
        return texttospeech_v1.TextToSpeechAsyncClient(client_options=ClientOptions(api_key=self._api_key))


def voice_settings(provider: str, voice: str, language: str):
    if provider == "azure":
        return AzureTTSService.Settings(voice=voice, language=LOCALES[language])
    return GoogleTTSService.Settings(voice=voice, language=LOCALES[language])


def make_tts(bot: dict[str, Any], keys: dict[str, Any], language: str, sample_rate: int) -> FrameProcessor:
    voice = bot["voices"][language]
    if voice["provider"] == "azure":
        return AzureTTSService(api_key=keys["azure"], region=keys["azureRegion"], sample_rate=sample_rate, settings=voice_settings("azure", voice["voice"], language))
    return ApiKeyGoogleTTS(api_key=keys["google"], sample_rate=sample_rate, settings=voice_settings("google", voice["voice"], language))
