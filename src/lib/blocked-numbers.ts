import { humanizeEnum } from "@/lib/display/status";
import { PRIVACY_DO_NOT_CONTACT_REASON } from "@/lib/privacy-requests";

// Phone numbers a workspace doesn't call or message, one list per channel ("CommunicationSuppression").
// Email addresses have their own list (Settings › Messaging & AI › Email).

export const BLOCKED_CHANNELS = ["PHONE", "SMS", "WHATSAPP"] as const;
export type BlockedChannel = (typeof BLOCKED_CHANNELS)[number];
export type BlockedNumber = { id: string; address: string; reason: string | null; createdAt: string };
export type BlockedNumbersPage = { rows: BlockedNumber[]; total: number; next: string | null };

export const isBlockedChannel = (value: unknown): value is BlockedChannel => BLOCKED_CHANNELS.some((channel) => channel === value);

/** The person asked for it themselves, so lifting it needs their word. */
export const askedByPerson = (reason: string | null) => /^(stop|unsubscribe|opt|quit|cancel|end\b)/i.test(reason ?? "") || reason === PRIVACY_DO_NOT_CONTACT_REASON;

export function blockedReasonLabel(reason: string | null): string {
  const text = (reason ?? "").trim();
  if (!text || text === "MANUAL" || text === "Manual suppression") return "Added by an admin";
  if (/^stop/i.test(text)) return "They replied STOP";
  if (text === PRIVACY_DO_NOT_CONTACT_REASON) return "Kept after a privacy request";
  return /^[A-Z0-9_]+$/.test(text) ? humanizeEnum(text) : text;
}
