// Communications P2 WP-G: sender address and From-name rules. Pure and browser-safe; the database
// repeats the same rules as CHECK constraints (migration 0180).
//
// Addresses: a dot-atom local part (no quotes, spaces or control characters) at an A-label domain.
// The local part keeps its case (spec §14: do not assume local-part rules); the domain is lowercase.
// Comparisons for uniqueness and "is this someone's login email" are case-insensitive, which is the
// safe direction for anti-impersonation.

const ATEXT = "A-Za-z0-9!#$%&'*+/=?^_`{|}~-";
const LOCAL = new RegExp(`^[${ATEXT}]+(\\.[${ATEXT}]+)*$`);
const DOMAIN_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export type ParsedAddress = { address: string; local: string; domain: string };
export type AddressError = "ADDRESS_INVALID";

/** Parses `local@domain` where domain is already an A-label (lowercased here). No IDN conversion. */
export function parseSenderAddress(input: unknown): { ok: true; value: ParsedAddress } | { ok: false; code: AddressError } {
  const fail = { ok: false as const, code: "ADDRESS_INVALID" as const };
  if (typeof input !== "string") return fail;
  const text = input.trim();
  if (!text || text.length > 254 || /[\s\u0000-\u001f\u007f<>"\\,;:()[\]]/.test(text)) return fail;
  const at = text.lastIndexOf("@");
  if (at <= 0 || at !== text.indexOf("@")) return fail;
  const local = text.slice(0, at);
  const domain = text.slice(at + 1).toLowerCase();
  if (local.length > 64 || !LOCAL.test(local)) return fail;
  const labels = domain.split(".");
  if (labels.length < 2 || domain.length > 253 || labels.some(label => !DOMAIN_LABEL.test(label))) return fail;
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return fail;
  return { ok: true, value: { address: `${local}@${domain}`, local, domain } };
}

/** Builds an address on a domain from a local part the admin typed. */
export function addressOnDomain(localPart: unknown, domain: string) {
  if (typeof localPart !== "string") return parseSenderAddress(null);
  return parseSenderAddress(`${localPart.trim()}@${domain}`);
}

export function sameAddress(a: string | null | undefined, b: string | null | undefined) {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

export function addressDomain(address: string) {
  return address.slice(address.lastIndexOf("@") + 1).toLowerCase();
}

/**
 * From display name: 1-100 characters after trimming; no control characters (CR/LF header
 * injection), no angle brackets, double quotes, backslash or @ (an address-looking name is the
 * classic display-name spoof), and no bidirectional-override characters.
 */
export function normalizeFromName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const name = input.trim();
  if (!name || name.length > 100) return null;
  if (/[\u0000-\u001f\u007f<>"\\@]/.test(name)) return null;
  if (/[\u202a-\u202e\u2066-\u2069\u200e\u200f]/.test(name)) return null;
  return name;
}
