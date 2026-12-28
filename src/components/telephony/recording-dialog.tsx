"use client";

import { useEffect, useRef, useState } from "react";
import { Download, Pause, Play, Volume2 } from "lucide-react";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { fetchRecording, nextSpeed, playTime, RecordingProblem, type RecordingSpeed } from "@/lib/call-recording";

type Problem = { message: string; final: boolean };
const problemOf = (error: unknown): Problem => error instanceof RecordingProblem
    ? { message: error.message, final: error.final }
    : { message: "The recording couldn't be opened. Check your connection and try again.", final: false };

/** Plays one call's recording, and offers it as a file. The sound stops when the window closes. */
export function RecordingDialog({ open, onClose, callId, about }: { open: boolean; onClose: () => void; callId: string; about: string }) {
    // Nothing to download either: no access, or no recording any more.
    const [gone, setGone] = useState(false);
    const [saving, setSaving] = useState(false);
    const [saveProblem, setSaveProblem] = useState<string | null>(null);
    const download = async () => {
        setSaving(true);
        setSaveProblem(null);
        try {
            const { file, name } = await fetchRecording(callId, "DOWNLOAD");
            const url = URL.createObjectURL(file);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = name;
            anchor.click();
            setTimeout(() => URL.revokeObjectURL(url), 10_000);
        } catch (error) {
            setSaveProblem(problemOf(error).message);
        } finally {
            setSaving(false);
        }
    };
    const close = () => { setSaveProblem(null); setGone(false); onClose(); };
    return (
        <StandardDialog
            open={open}
            onClose={close}
            maxWidth="xs"
            icon={<Volume2 className="size-[18px]" aria-hidden />}
            title="Call recording"
            subtitle={about}
            actions={<Button variant="outline" isLoading={saving} disabled={saving || gone} onClick={() => void download()}>{saving ? null : <Download aria-hidden />}Download</Button>}
        >
            <Player callId={callId} onGone={() => setGone(true)} />
            {saveProblem ? <p role="alert" className="mt-2 break-words text-sm text-destructive">{saveProblem}</p> : null}
        </StandardDialog>
    );
}

function Player({ callId, onGone }: { callId: string; onGone: () => void }) {
    const [address, setAddress] = useState<string | null>(null);
    const [problem, setProblem] = useState<Problem | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [playing, setPlaying] = useState(false);
    const [at, setAt] = useState(0);
    const [length, setLength] = useState(0);
    const [speed, setSpeed] = useState<RecordingSpeed>(1);
    const audio = useRef<HTMLAudioElement>(null);
    const tellGone = useRef(onGone);
    useEffect(() => { tellGone.current = onGone; });

    // The whole file at once: moving along it needs no more requests, and one listen is one line in the
    // audit log.
    useEffect(() => {
        const controller = new AbortController();
        let url: string | null = null;
        fetchRecording(callId, "PLAY", controller.signal).then(({ file }) => {
            if (controller.signal.aborted) return;
            url = URL.createObjectURL(file);
            setAddress(url);
        }).catch((error) => {
            if (controller.signal.aborted) return;
            const found = problemOf(error);
            setProblem(found);
            if (found.final) tellGone.current();
        });
        return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
    }, [callId, attempt]);

    if (problem) return <ErrorState variant="inline" title="This recording can't be played" description={problem.message} onRetry={problem.final ? undefined : () => { setProblem(null); setAddress(null); setAttempt((value) => value + 1); }} />;

    const toggle = () => {
        const player = audio.current;
        if (!player) return;
        if (player.paused) void player.play().catch(() => undefined);
        else player.pause();
    };
    const seek = (seconds: number) => {
        if (audio.current) audio.current.currentTime = seconds;
        setAt(seconds);
    };
    const changeSpeed = () => {
        const next = nextSpeed(speed);
        if (audio.current) audio.current.playbackRate = next;
        setSpeed(next);
    };
    return (
        <div className="flex min-h-[66px] items-center gap-3 rounded-md border p-3" aria-busy={!address}>
            {address ? (
                <>
                    {/* A phone call's recording has no caption file. */}
                    {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
                    <audio
                        ref={audio}
                        src={address}
                        autoPlay
                        onPlay={() => setPlaying(true)}
                        onPause={() => setPlaying(false)}
                        onEnded={() => setPlaying(false)}
                        onTimeUpdate={(event) => setAt(event.currentTarget.currentTime)}
                        onDurationChange={(event) => setLength(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0)}
                        onError={() => setProblem({ message: "This browser can't play this kind of recording. Download it to listen.", final: true })}
                    />
                    <Button size="icon" className="size-10 rounded-full" aria-label={playing ? "Pause" : "Play"} onClick={toggle}>{playing ? <Pause className="size-[18px]" aria-hidden /> : <Play className="size-[18px]" aria-hidden />}</Button>
                    <div className="min-w-0 flex-1">
                        <input
                            type="range"
                            min={0}
                            max={length || 1}
                            step="any"
                            value={Math.min(at, length || 1)}
                            disabled={!length}
                            aria-label="Position in the recording"
                            aria-valuetext={`${playTime(at)} of ${playTime(length)}`}
                            onChange={(event) => seek(Number(event.target.value))}
                            className="block h-5 w-full cursor-pointer rounded-sm accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        />
                        <div className="flex justify-between text-xs tabular-nums text-muted-foreground"><span>{playTime(at)}</span><span>{length ? playTime(length) : "–"}</span></div>
                    </div>
                    <Button variant="outline" size="sm" className="w-14 tabular-nums" aria-label={`Speed ${speed}×. Change the speed`} onClick={changeSpeed}>{speed}×</Button>
                </>
            ) : (
                <>
                    <span role="status" className="sr-only">Loading the recording</span>
                    <Skeleton className="size-10 shrink-0 rounded-full" />
                    <Skeleton className="h-2 flex-1" />
                    <Skeleton className="h-8 w-14" />
                </>
            )}
        </div>
    );
}
