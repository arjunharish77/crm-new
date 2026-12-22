"""The providers a conversation uses: Groq Whisper or Sarvam to hear (decision 36), Groq or Claude
to talk (with instant failover, decision 28), and Google or Azure to speak (decision 7, 33).

Every provider fails fast (review 22 Dec 2026): the SDKs' own retries are off, because they
honour "try again in N seconds" for up to two minutes, and a reply that hasn't started within a
few seconds counts as failed. A failure then switches to the other provider at once, or the bot
tells the caller, so a refused or slow request never becomes dead air.
"""

import asyncio
from typing import Any, Awaitable, Callable

import openai
from anthropic import AsyncAnthropic

from google.api_core.client_options import ClientOptions
from google.cloud import texttospeech_v1
from loguru import logger
from pipecat.frames.frames import ErrorFrame, LLMFullResponseStartFrame, LLMTextFrame, TranscriptionFrame
from pipecat.pipeline.llm_switcher import LLMSwitcher
from pipecat.pipeline.service_switcher import ServiceSwitcher, ServiceSwitcherStrategyManual
from pipecat.processors.frame_processor import FrameDirection, FrameProcessor
from pipecat.services.anthropic.llm import AnthropicLLMService
from pipecat.services.azure.tts import AzureTTSService
from pipecat.services.google.tts import GoogleTTSService
from pipecat.services.groq.llm import GroqLLMService
from pipecat.services.groq.stt import GroqSTTService
from pipecat.utils.time import time_now_iso8601

LOCALES = {"hi": "hi-IN", "en": "en-IN"}
WHISPER_MODEL = "whisper-large-v3"
WHISPER_LANGUAGES = {"hindi": "hi", "english": "en"}
REPLY_MAX_TOKENS = 300
# How long the AI may take to start replying before the turn counts as failed and the other AI
# answers. Groq and Claude normally start within a second.
FIRST_REPLY_TIMEOUT_SECONDS = 3.5
# How long one Whisper transcription may take before the caller is asked to repeat.
STT_TIMEOUT_SECONDS = 6.0
SARVAM_MODEL = "saaras:v4"
# Sarvam's realtime endpoint detects the language with "auto"; it refuses "unknown" (the batch API's
# value, and Pipecat's default), which dropped every Sarvam session on the 22 Dec test call.
SARVAM_LANGUAGE = "auto"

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
    """Tells the conversation whether the reply being generated has spoken words yet. Set from the
    AI's own task, before it runs any tool, so a tool can tell whether the caller already heard
    something (Conversation.reply_has_words)."""

    reply_words_listener: Callable[[bool], None] | None = None

    async def push_frame(self, frame, direction: FrameDirection = FrameDirection.DOWNSTREAM):
        listener = self.reply_words_listener
        if listener is not None:
            if isinstance(frame, LLMFullResponseStartFrame):
                listener(False)
            elif isinstance(frame, LLMTextFrame) and (frame.text or "").strip():
                listener(True)
        await super().push_frame(frame, direction)


class FastGroqLLM(ReplyWords, GroqLLMService):
    """Groq without the SDK's hidden retries, and with a limit on how long the reply may take to start."""

    def __init__(self, *, first_reply_timeout: float = FIRST_REPLY_TIMEOUT_SECONDS, **kwargs):
        super().__init__(**kwargs)
        self._client = self._client.with_options(max_retries=0)
        self._first_reply_timeout = first_reply_timeout

    async def get_chat_completions(self, context):
        return await asyncio.wait_for(super().get_chat_completions(context), timeout=self._first_reply_timeout)


class FastClaudeLLM(ReplyWords, AnthropicLLMService):
    """Claude without the SDK's hidden retries, and with a limit on how long the reply may take to start."""

    def __init__(self, *, api_key: str, base_url: str | None = None, first_reply_timeout: float = FIRST_REPLY_TIMEOUT_SECONDS, **kwargs):
        client = AsyncAnthropic(api_key=api_key, base_url=base_url, max_retries=0)
        super().__init__(api_key=api_key, client=client, **kwargs)
        self._first_reply_timeout = first_reply_timeout

    async def _create_message_stream(self, api_call, params):
        return await asyncio.wait_for(super()._create_message_stream(api_call, params), timeout=self._first_reply_timeout)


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


def make_sarvam_stt(api_key: str):
    """Sarvam streaming speech-to-text (decision 36): built for Indian phone audio and Hindi-English
    mixing. Our own speech detection decides when the caller has finished (manual endpointing),
    so turn-taking works the same as with Whisper. Imported here so the service runs without the
    Sarvam package when no bot uses it."""
    from pipecat.services.sarvam.stt import SarvamRealtimeSTTService

    return SarvamRealtimeSTTService(
        api_key=api_key,
        endpointing="manual",
        settings=SarvamRealtimeSTTService.Settings(model=SARVAM_MODEL, language_code=SARVAM_LANGUAGE, mode="codemix"),
    )


def make_stt(bot: dict[str, Any], keys: dict[str, Any], *, prompt: str | None, current_language: Callable[[], str], on_failure: FailureCallback | None):
    """The conversation's speech-to-text: the bot's choice, with Whisper as the fallback for Sarvam
    when a Groq key is saved (FailoverOnAnyError, like the AI)."""
    whisper = GroqWhisperSTT(api_key=keys["groq"], prompt=prompt, current_language=current_language, on_failure=on_failure) if keys.get("groq") else None
    if (bot.get("stt") or "groq-whisper") == "sarvam" and keys.get("sarvam"):
        sarvam = make_sarvam_stt(keys["sarvam"])
        if whisper:
            return ServiceSwitcher(services=[sarvam, whisper], strategy_type=FailoverOnAnyError)
        return sarvam
    if not whisper:
        raise RuntimeError("No speech-to-text key is available for this conversation")
    return whisper


def whisper_prompt(bot: dict[str, Any]) -> str:
    """Words Whisper should spell right: names, courses, the allowed answers."""
    words: list[str] = [bot.get("botName", "")]
    details = (bot.get("caller") or {}).get("details") or {}
    for key in ("lead.name", "lead.firstName", "owner.name", "opportunity.title", "opportunity.type"):
        if details.get(key):
            words.append(str(details[key]))
    for field in bot.get("fields", []):
        words.extend(str(option) for option in field.get("options") or [])
    seen: list[str] = []
    for word in words:
        word = word.strip()
        if word and word not in seen:
            seen.append(word)
    return ("Hindi and English phone call. " + ", ".join(seen))[:600]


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
