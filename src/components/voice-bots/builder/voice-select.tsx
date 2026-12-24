"use client";

import { useEffect, useRef, useState } from "react";
import { Play, Square } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";

type Voice = { name: string; label: string; gender: string | null };

const SAMPLES = {
    hi: "नमस्ते! मैं आपकी एडमिशन से जुड़ी जानकारी में मदद के लिए कॉल कर रही हूँ।",
    en: "Hello! I'm calling to help you with your admission enquiry.",
} as const;

// The voice for one language: provider, voice and "Play sample" (decision 7: Google Chirp 3 HD,
// Azure as the backup). Voices are read from the provider, so only ones that exist are offered.
export function VoiceSelect({ language, value, onChange, providers }: {
    language: "hi" | "en";
    value: { provider: "google" | "azure"; voice: string };
    onChange: (value: { provider: "google" | "azure"; voice: string }) => void;
    providers: { google: boolean; azure: boolean };
}) {
    const [voices, setVoices] = useState<Voice[] | null>(null);
    const [loadFailed, setLoadFailed] = useState(false);
    const [playing, setPlaying] = useState(false);
    const [loadingSample, setLoadingSample] = useState(false);
    const audio = useRef<HTMLAudioElement | null>(null);
    const configured = providers[value.provider];
    const languageLabel = language === "hi" ? "Hindi" : "English";

    useEffect(() => {
        setVoices(null);
        setLoadFailed(false);
        if (!configured) return;
        let active = true;
        apiFetch<Voice[]>(`/voice-bots/providers/voices?provider=${value.provider}&language=${language}`)
            .then((rows) => { if (active) setVoices(Array.isArray(rows) ? rows : []); })
            .catch(() => { if (active) setLoadFailed(true); });
        return () => { active = false; };
    }, [configured, value.provider, language]);

    useEffect(() => () => { audio.current?.pause(); }, []);

    const play = async () => {
        if (playing) { audio.current?.pause(); setPlaying(false); return; }
        setLoadingSample(true);
        try {
            const response = await fetch("/api/voice-bots/providers/sample", {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ provider: value.provider, voice: value.voice, language, text: SAMPLES[language] }),
            });
            if (!response.ok) throw new Error((await response.json().catch(() => null))?.message || "The sample couldn't be played");
            const url = URL.createObjectURL(await response.blob());
            audio.current?.pause();
            audio.current = new Audio(url);
            audio.current.onended = () => { setPlaying(false); URL.revokeObjectURL(url); };
            await audio.current.play();
            setPlaying(true);
        } catch (error: any) {
            toast.error(error?.message || "The sample couldn't be played");
        } finally {
            setLoadingSample(false);
        }
    };

    // One compact row per language: its name, the provider, the voice and "Play sample".
    return (
        <div role="group" aria-labelledby={`voice-${language}-title`} className="grid min-w-0 items-center gap-x-3 gap-y-1.5 sm:grid-cols-[6.5rem_minmax(0,8rem)_minmax(0,1fr)_auto]">
            <span id={`voice-${language}-title`} className="text-sm font-medium">{languageLabel} voice</span>
            <div className="min-w-0">
                <Label htmlFor={`voice-${language}-provider`} className="sr-only">{languageLabel} voice provider</Label>
                <Select value={value.provider} onValueChange={(provider) => onChange({ provider: provider as "google" | "azure", voice: "" })}>
                    <SelectTrigger id={`voice-${language}-provider`} className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent>
                        <SelectItem value="google">Google</SelectItem>
                        <SelectItem value="azure">Azure</SelectItem>
                    </SelectContent>
                </Select>
            </div>
            <div className="min-w-0">
                <Label htmlFor={`voice-${language}-voice`} className="sr-only">{languageLabel} voice</Label>
                <Select value={value.voice || undefined} onValueChange={(voice) => onChange({ ...value, voice })} disabled={!configured || !voices?.length}>
                    <SelectTrigger id={`voice-${language}-voice`} className="w-full">
                        <SelectValue placeholder={!configured ? "Add the key in Providers" : loadFailed ? "Voices couldn't be loaded" : voices === null ? "Loading voices…" : voices.length ? "Choose a voice" : "No Indian voices found"} />
                    </SelectTrigger>
                    <SelectContent>
                        {(voices ?? []).map((voice) => (
                            <SelectItem key={voice.name} value={voice.name}>
                                {voice.label}{voice.gender ? <span className="text-muted-foreground"> · {voice.gender}</span> : null}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </div>
            <Button type="button" variant="outline" onClick={play} disabled={!value.voice || loadingSample} isLoading={loadingSample} aria-label={playing ? `Stop the ${languageLabel} sample` : `Play a ${languageLabel} sample`}>
                {playing ? <Square className="size-4" aria-hidden /> : <Play className="size-4" aria-hidden />}
                {playing ? "Stop" : "Play sample"}
            </Button>
        </div>
    );
}
