// How a call reads in the record pages (Activity on the server, Communications in the browser). Pure.

// "8 s", "3 min 20 s", "1 h 5 min": talk time in the call's one-line summary.
export function formatCallDuration(seconds: unknown): string | null {
  const total = Math.round(Number(seconds));
  if (!Number.isFinite(total) || total <= 0) return null;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = total % 60;
  if (hours) return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
  if (minutes) return rest ? `${minutes} min ${rest} s` : `${minutes} min`;
  return `${rest} s`;
}

const CALL_STATUS_WORDS: Record<string, string> = {
  COMPLETED: "Answered", ANSWERED: "Answered", ANSWER: "Answered", CONNECTED: "Answered", BUSY: "Busy",
  NO_ANSWER: "No answer", NOANSWER: "No answer", MISSED: "Missed", FAILED: "Failed", CANCELLED: "Cancelled", CANCELED: "Cancelled",
  VOICEMAIL: "Voicemail", IN_PROGRESS: "In progress", RINGING: "Ringing", INITIATED: "Calling", QUEUED: "Waiting",
};

/** The dialler's status in words; one that isn't known is written out ("cancel by agent" → "Cancel by agent"). */
export function callStatusLabel(status: string | null | undefined): string | null {
  const text = String(status ?? "").trim().toLowerCase().replace(/[-_\s]+/g, " ");
  if (!text) return null;
  return CALL_STATUS_WORDS[text.toUpperCase().replace(/ /g, "_")] ?? text.charAt(0).toUpperCase() + text.slice(1);
}

// "Outgoing call · 3 min 20 s"; its status is shown beside it and its disposition is an entry of its own.
export function callSummary(call: { direction?: string | null; duration?: number | null }): string {
  const direction = String(call.direction ?? "").toUpperCase();
  const duration = formatCallDuration(call.duration);
  return [direction === "INBOUND" ? "Incoming call" : direction === "OUTBOUND" ? "Outgoing call" : "Call", duration].filter(Boolean).join(" · ");
}
