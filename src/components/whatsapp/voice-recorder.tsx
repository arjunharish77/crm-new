"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SendHorizontal, Square, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { IconButton } from "@/components/ui/icon-button";
import { clock, MAX_VOICE_SECONDS, VOICE_BITS_PER_SECOND, webmToOgg } from "@/lib/whatsapp/voice";

const FORMATS = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/mp4"];
export const canRecord = () => typeof MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia && FORMATS.some((format) => MediaRecorder.isTypeSupported(format));

const micProblem = (error: unknown) => {
    const name = (error as { name?: string })?.name;
    if (name === "NotAllowedError") return "The browser blocked the microphone. Allow it for this site in the browser's settings, then try again.";
    if (name === "NotFoundError") return "No microphone was found.";
    return "The microphone couldn't be started. Check that no other app is using it, then try again.";
};

/** The recording as a file WhatsApp takes. */
async function toFile(recording: Blob): Promise<File | null> {
    const type = recording.type.split(";")[0];
    if (type === "audio/webm") {
        const ogg = webmToOgg(new Uint8Array(await recording.arrayBuffer()));
        return ogg && new File([ogg], "Voice message.ogg", { type: "audio/ogg" });
    }
    return recording.size ? new File([recording], type === "audio/mp4" ? "Voice message.m4a" : "Voice message.ogg", { type }) : null;
}

/**
 * Records a voice message in place of the message box. It can be listened to before sending, and stays
 * here until it is really sent, so a failed send never loses it.
 */
export function VoiceRecorder({ onSend, onClose }: { onSend: (file: File) => Promise<boolean>; onClose: () => void }) {
    const [seconds, setSeconds] = useState(0);
    const [phase, setPhase] = useState<"STARTING" | "RECORDING" | "READY" | "SENDING">("STARTING");
    const [recorded, setRecorded] = useState<{ file: File; address: string } | null>(null);
    const recorder = useRef<MediaRecorder | null>(null);
    const sendWhenDone = useRef(false);
    // The parent makes these again on every key press; the recording must not restart with them.
    const latest = useRef({ onSend, onClose });
    useEffect(() => { latest.current = { onSend, onClose }; });

    const deliver = useCallback(async (file: File) => {
        setPhase("SENDING");
        if (await latest.current.onSend(file)) latest.current.onClose();
        else setPhase("READY");
    }, []);

    useEffect(() => {
        let gone = false, address: string | null = null, timer: ReturnType<typeof setInterval> | undefined;
        let microphone: MediaStream | null = null, mixer: AudioContext | null = null;
        const release = () => { clearInterval(timer); microphone?.getTracks().forEach((track) => track.stop()); void mixer?.close().catch(() => undefined); mixer = null; };
        const start = async () => {
            microphone = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
            if (gone) return release();
            // WhatsApp takes one channel only, and some headsets give two.
            mixer = new AudioContext();
            await mixer.resume();
            if (gone) return release();
            const output = new MediaStreamAudioDestinationNode(mixer, { channelCount: 1, channelCountMode: "explicit" });
            mixer.createMediaStreamSource(microphone).connect(output);
            const mine = new MediaRecorder(output.stream, { mimeType: FORMATS.find((format) => MediaRecorder.isTypeSupported(format)), audioBitsPerSecond: VOICE_BITS_PER_SECOND });
            const parts: Blob[] = [];
            mine.ondataavailable = (event) => { if (event.data.size) parts.push(event.data); };
            mine.onstop = async () => {
                release();
                if (gone) return;
                const file = await toFile(new Blob(parts, { type: mine.mimeType })).catch(() => null);
                if (gone) return;
                if (!file) { toast.error("Nothing was recorded. Try again."); latest.current.onClose(); return; }
                address = URL.createObjectURL(file);
                setRecorded({ file, address });
                if (sendWhenDone.current) void deliver(file); else setPhase("READY");
            };
            // A headset unplugged while recording keeps what was said so far.
            microphone.getAudioTracks()[0]?.addEventListener("ended", () => { if (mine.state === "recording") mine.stop(); });
            const began = Date.now();
            timer = setInterval(() => {
                const passed = (Date.now() - began) / 1000;
                setSeconds(Math.min(passed, MAX_VOICE_SECONDS));
                if (passed >= MAX_VOICE_SECONDS && mine.state === "recording") mine.stop();
            }, 200);
            recorder.current = mine;
            mine.start(1000);
            setPhase("RECORDING");
        };
        start().catch((error) => { release(); if (!gone) { toast.error(micProblem(error)); latest.current.onClose(); } });
        return () => {
            gone = true;
            if (recorder.current?.state === "recording") recorder.current.stop();
            release();
            if (address) URL.revokeObjectURL(address);
        };
    }, [deliver]);

    const recording = phase === "RECORDING";
    const send = () => {
        if (recorded) { void deliver(recorded.file); return; }
        sendWhenDone.current = true;
        recorder.current?.stop();
    };
    return (
        // Escape closes the chat window, which would throw the recording away.
        <div role="group" aria-label="Voice message" className="flex min-h-9 items-center gap-1" onKeyDown={(event) => { if (event.key === "Escape") event.preventDefault(); }}>
            <IconButton label="Delete the recording" disabled={phase === "SENDING"} onClick={onClose}><Trash2 className="size-4" /></IconButton>
            {recorded ? (
                <audio controls src={recorded.address} aria-label="Your recording" className="h-9 min-w-0 flex-1" />
            ) : (
                <p className="flex min-w-0 flex-1 items-center gap-2 px-1 text-sm">
                    <span aria-hidden className={recording ? "size-2.5 shrink-0 animate-pulse rounded-full bg-destructive motion-reduce:animate-none" : "size-2.5 shrink-0 rounded-full bg-muted-foreground"} />
                    <span role="status">{recording ? "Recording" : phase === "SENDING" ? "Sending" : "Starting the microphone"}</span>
                    {recording ? <span className="tabular-nums text-muted-foreground">{clock(seconds)} of {clock(MAX_VOICE_SECONDS)}</span> : null}
                </p>
            )}
            {!recorded ? <IconButton label="Stop and listen" disabled={!recording} onClick={() => recorder.current?.stop()}><Square className="size-4" /></IconButton> : null}
            <IconButton label={phase === "SENDING" ? "Sending" : "Send the voice message"} variant="default" disabled={!recording && phase !== "READY"} onClick={send}><SendHorizontal className="size-4" /></IconButton>
        </div>
    );
}
