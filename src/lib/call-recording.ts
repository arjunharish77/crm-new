// A call's recording in the browser. Always through the CRM's own address, which checks access, writes the
// audit entry and fetches the file from the dialler; the dialler's link never reaches the browser.

/** `final`: trying again won't help (no access, or no recording any more). */
export class RecordingProblem extends Error {
    constructor(message: string, readonly final: boolean) { super(message); }
}

export async function fetchRecording(callId: string, action: "PLAY" | "DOWNLOAD", signal?: AbortSignal): Promise<{ file: Blob; name: string }> {
    const response = await fetch(`/api/telephony/call-recordings/${encodeURIComponent(callId)}/media?action=${action}`, { signal });
    if (!response.ok) {
        const text = await response.text().catch(() => "");
        let message = text;
        try { message = String(JSON.parse(text)?.message ?? ""); } catch { /* a plain sentence */ }
        if (response.status === 429) message = "Too many requests at once. Wait a moment, then try again.";
        throw new RecordingProblem(message && message.length < 200 && !message.startsWith("<") ? message : "The recording couldn't be opened. Try again in a moment.", [401, 403, 404, 413].includes(response.status));
    }
    const name = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? "call-recording.mp3";
    return { file: await response.blob(), name };
}

/** "4:14", "1:02:09". */
export function playTime(seconds: number): string {
    const total = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
    const two = (value: number) => String(value).padStart(2, "0");
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    return hours ? `${hours}:${two(minutes)}:${two(total % 60)}` : `${minutes}:${two(total % 60)}`;
}

export const RECORDING_SPEEDS = [1, 1.5, 2] as const;
export type RecordingSpeed = (typeof RECORDING_SPEEDS)[number];
export const nextSpeed = (speed: RecordingSpeed): RecordingSpeed => RECORDING_SPEEDS[(RECORDING_SPEEDS.indexOf(speed) + 1) % RECORDING_SPEEDS.length];
