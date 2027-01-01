import { cleanLine } from "@/lib/clean-text";

// What counts as an email address (audit of January 2027, INT-14): one meaning for the browser, the routes, the import
// and every source that sends leads. Nothing of the server is imported here.

export const MOST_EMAIL = 254;
const LOCAL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;
const LABEL = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]{0,61}[\p{L}\p{N}\p{M}])?$/u;
const LAST_LABEL = /^(?:\p{L}[\p{L}\p{M}]+|xn--[a-z0-9-]+)$/iu;

/** The one address in a text, as it was typed: "Asha Rao <asha@example.com>" is asha@example.com. Null when it isn't exactly one that mail can reach. */
export function emailAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = cleanLine(value), address = /^[^<>]*<([^<>]+)>$/.exec(text)?.[1].trim() ?? text;
  const [local, domain, ...more] = address.split("@");
  if (!domain || more.length || address.length > MOST_EMAIL || local.length > 64 || !LOCAL.test(local)) return null;
  const labels = domain.split(".");
  return labels.length > 1 && labels.every((label) => LABEL.test(label)) && LAST_LABEL.test(labels.at(-1)!) ? address : null;
}
