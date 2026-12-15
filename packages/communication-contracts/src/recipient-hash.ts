import { createHash } from "node:crypto";
import { domainToASCII } from "node:url";

// Communications P1 (WP-8 / WP-9 wiring): the ONE recipient normalization + hash shared by the
// communications service (event intake writes comm.provider_event_inbox."recipientHash") and the
// CRM (the projection compares the intent's recipient with it, and suppression keys on it). Both
// sides must produce byte-identical hashes, so neither keeps its own copy.
//
// Rules: an optional `Name <addr>` wrapper is removed, the address is trimmed, the whole address is
// lower-cased, the domain is converted to its ASCII (punycode) form without a trailing dot. The
// hash is SHA-256 hex of the normalized address (64 hex characters, as the inbox column requires).
// Open for the owner (LEDGER WP-8): a keyed HMAC instead of plain SHA-256 (needs a shared key).

const DOMAIN = /^[a-z0-9.-]{1,253}$/;

export type ParsedRecipient = Readonly<{ normalized: string; domain: string }>;

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Normalizes an address for hashing, or returns null when it is not a single usable address. */
export function normalizeEmailAddress(raw: unknown): ParsedRecipient | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 512) return null;
  let address = raw.trim();
  const wrapped = /<([^<>]+)>\s*$/.exec(address);
  if (wrapped) address = wrapped[1].trim();
  if (/[\s<>]/.test(address) || address.length > 320) return null;
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return null;
  const local = address.slice(0, at).toLowerCase();
  if (local.length > 64) return null;
  const domain = domainToASCII(address.slice(at + 1).toLowerCase().replace(/\.$/, ""));
  if (!domain || !DOMAIN.test(domain) || !domain.includes(".")) return null;
  return Object.freeze({ normalized: `${local}@${domain}`, domain });
}

/** SHA-256 hex of an address already normalized by normalizeEmailAddress. */
export function recipientHash(normalized: string): string {
  return sha256Hex(normalized);
}
