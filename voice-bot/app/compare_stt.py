"""Compares speech-to-text settings on recordings of a real voice, as the bot would hear it on a phone.

    python -m app.compare_stt clip1.wav clip2.wav --terms "MBA,Online Manipal"

Run it by hand, in the voice-bot container; nothing in a call uses it. It asks for the Sarvam key
without showing it, never stores or prints it, turns each 16-bit mono WAV into 8 kHz phone audio and
transcribes it with each setting, sending audio at the speed of speech exactly as a call does. The
recordings go to Sarvam only. It answers what the 22 Dec phone test couldn't: whether short English
answers are misheard because the language is guessed, because the first moments of a word come before
Sarvam is told that speech started, or neither.
"""

import argparse
import asyncio
import base64
import getpass
import json
import wave
from pathlib import Path
from urllib.parse import urlencode

import numpy as np
import soxr
import websockets

from .services import SARVAM_CONNECT_TIMEOUT_SECONDS, SARVAM_MODEL

URL = "wss://api.sarvam.ai/speech-to-text-realtime/ws"
RATE = 8000
CHUNK_SECONDS = 0.1
# How far into a word our speech detection is when it reports a start (Silero's start_secs).
DETECTED_AFTER_SECONDS = 0.2

SETTINGS = {
    "now: guess language": {"language_code": "auto", "mode": "codemix"},
    "English": {"language_code": "en-IN", "mode": "codemix"},
    "Hindi": {"language_code": "hi-IN", "mode": "codemix"},
    "guess, start sent early": {"language_code": "auto", "mode": "codemix", "early": True},
    "English, start sent early": {"language_code": "en-IN", "mode": "codemix", "early": True},
}


def phone_audio(path: Path) -> np.ndarray:
    with wave.open(str(path)) as handle:
        if handle.getsampwidth() != 2 or handle.getnchannels() != 1:
            raise SystemExit(f"{path}: save it as a 16-bit mono WAV")
        samples = np.frombuffer(handle.readframes(handle.getnframes()), dtype=np.int16)
        return soxr.resample(samples, handle.getframerate(), RATE).astype(np.int16)


def speech_bounds(samples: np.ndarray) -> tuple[int, int]:
    """Where the talking starts and ends, by loudness in 20 ms steps."""
    step = RATE // 50
    loudness = np.array([np.abs(samples[i : i + step].astype(np.int32)).mean() for i in range(0, max(1, len(samples) - step), step)])
    loud = np.flatnonzero(loudness > max(150.0, loudness.max() * 0.08)) if len(loudness) else np.array([])
    return (0, len(samples)) if not len(loud) else (int(loud[0]) * step, min(len(samples), int(loud[-1] + 1) * step))


async def transcribe(key: str, samples: np.ndarray, setting: dict, terms: list[str]) -> str:
    query = {"model": SARVAM_MODEL, "endpointing": "manual", "stream_type": "balanced", "encoding": "linear16", "sample_rate": RATE,
             "language_code": setting["language_code"], "mode": setting["mode"], **({"keyterms": json.dumps(terms, ensure_ascii=False)} if terms else {})}
    first, last = speech_bounds(samples)
    start = 0 if setting.get("early") else first + int(DETECTED_AFTER_SECONDS * RATE)
    chunk = int(CHUNK_SECONDS * RATE)
    async with websockets.connect(f"{URL}?{urlencode(query)}", additional_headers={"API-SUBSCRIPTION-KEY": key}, open_timeout=SARVAM_CONNECT_TIMEOUT_SECONDS * 2) as socket:
        started = False
        for offset in range(0, last + chunk, chunk):
            if not started and offset >= start:
                await socket.send(json.dumps({"event": "speech_start"}))
                started = True
            piece = samples[offset : offset + chunk].tobytes()
            if piece:
                await socket.send(json.dumps({"event": "audio_input", "audio": base64.b64encode(piece).decode()}))
            await asyncio.sleep(CHUNK_SECONDS)
        await socket.send(json.dumps({"event": "speech_end"}))
        while True:
            message = json.loads(await asyncio.wait_for(socket.recv(), 10))
            if message.get("event") == "transcript.final":
                return (message.get("text") or "").strip() or "(nothing)"
            if message.get("event") == "error":
                return f"refused: {str(message.get('message') or message.get('error') or message)[:120]}"


async def main():
    parser = argparse.ArgumentParser(description="Compare Sarvam settings on recordings of a voice")
    parser.add_argument("files", nargs="+", type=Path)
    parser.add_argument("--terms", default="", help="names and courses to expect, separated by commas")
    options = parser.parse_args()
    terms = [term.strip() for term in options.terms.split(",") if term.strip()]
    clips = [(path, phone_audio(path)) for path in options.files]
    key = getpass.getpass("Sarvam key (not shown): ").strip()
    settings = list(SETTINGS.items())
    for path, samples in clips:
        print(f"\n{path.name}")
        for name, setting in settings:
            for label, words in ((name, []), *(((f"{name} + key terms", terms),) if terms else ())):
                try:
                    heard = await transcribe(key, samples, setting, words)
                except Exception as error:
                    heard = f"failed: {type(error).__name__}"
                print(f"  {label:<40} {heard}")


if __name__ == "__main__":
    asyncio.run(main())
