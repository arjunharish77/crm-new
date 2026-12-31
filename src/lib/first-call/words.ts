import { END_REASONS, START_LABELS } from "./rules";
import type { FirstCallView, OfferView } from "./view";

// First calls in words, for the list, the window and the lead's page.

export type Tone = "success" | "warning" | "danger" | "info" | "neutral";
export function stateOf(call: Pick<FirstCallView, "status" | "asked" | "endReason" | "tryNo" | "nextAt" | "taken">, now = Date.now()): { label: string; tone: Tone } {
  switch (call.status) {
    case "OFFERING": return call.asked.length ? { label: "Being offered", tone: "info" } : { label: "Nobody is free", tone: "danger" };
    case "RINGING": return { label: "Ringing", tone: "info" };
    case "BOT": return { label: "With the voice bot", tone: "info" };
    case "CALLING": return { label: "On the call", tone: "success" };
    case "WAITING": return call.nextAt && Date.parse(call.nextAt) > now ? { label: call.tryNo ? "No answer yet" : "Waits for working time", tone: "neutral" } : { label: "Starting", tone: "info" };
    default: return { label: END_REASONS[call.endReason ?? "STOPPED"], tone: call.endReason === "REACHED" || call.endReason === "BOOKED" || call.endReason === "REPLIED" ? "success" : call.endReason === "NO_ANSWER" || call.endReason === "TOO_OLD" ? "warning" : "neutral" };
  }
}
export const startText = (call: Pick<FirstCallView, "start">) => START_LABELS[call.start];
export const tryLine = (call: Pick<FirstCallView, "tryNo" | "tries">) => `Call ${call.tryNo + 1} of ${call.tries + 1}`;
/** Who has it now: the one on the call, or those who are asked. */
export function whoText(call: Pick<FirstCallView, "status" | "asked" | "taken">): string {
  if (call.status === "BOT") return "Voice bot";
  if (call.status === "CALLING" || call.status === "ENDED") return call.taken?.name ?? "";
  if (!call.asked.length) return "";
  return call.asked.length <= 2 ? call.asked.map((one) => one.name).join(", ") : `${call.asked[0].name} and ${call.asked.length - 1} others`;
}
export function offerText(offer: Pick<OfferView, "kind" | "status" | "seen" | "givenBy">): string {
  const asked = offer.kind === "GIVEN" ? (offer.givenBy ? `Given by ${offer.givenBy}` : "Booked with them") : offer.kind === "RING" ? "Their phone rang" : offer.kind === "ALL" ? "Asked together with everyone" : "Asked";
  const answer = { OPEN: "waiting for an answer", TAKEN: "took it", DECLINED: "said not now", MISSED: offer.seen || offer.kind === "RING" ? "didn't take it" : "didn't see it", GONE: "somebody else took it, or it ended" }[offer.status];
  return `${asked}, ${answer}`;
}
