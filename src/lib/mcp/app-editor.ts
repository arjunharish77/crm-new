import { isIP } from "node:net";
import { parse } from "tldts";
import { plainHttpsUrl, type McpAppRow } from "@/lib/mcp/app-rules";
import { parseCidr } from "@/lib/server/workspace-networks";

// What a Super Admin may save as an approved AI app. The same address check as at sign-in (app-rules.ts), so
// nothing can be saved that would never match, and nothing wide: no patterns, no shared hosting site, no
// large address ranges. Used on the server only.

export type McpAppDetails = Pick<McpAppRow, "name" | "clientId" | "clientIdRule" | "redirectUris" | "loopback" | "addressRanges" | "isActive">;
export class McpAppError extends Error {}

const refuse = (message: string): never => { throw new McpAppError(message); };
export const MAX_RETURN_ADDRESSES = 10;
export const MAX_ADDRESS_RANGES = 50;
// The widest range taken: Claude's own published ones are /20 and /21.
const WIDEST = { ipv4: 16, ipv6: 32 } as const;

/** The site of an address, or null when it isn't a public website of its own. */
function siteOf(value: string) {
  if (value.includes("*") || value.includes("%")) return null;
  const url = plainHttpsUrl(value);
  if (!url || !/^[a-z0-9.-]+$/.test(url.hostname) || isIP(url.hostname)) return null;
  // Shared hosting names count as endings too: "github.io" is nobody's site, "team.github.io" is.
  const parsed = parse(url.hostname, { allowPrivateDomains: true });
  return parsed.domain && (parsed.isIcann || parsed.isPrivate) ? { url, site: parsed.domain } : null;
}

function readList(value: unknown, most: number, what: string): string[] {
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string")) return refuse(`The ${what} couldn't be read. Try again.`);
  const list = [...new Set(value.map((item) => item.trim()).filter(Boolean))];
  return list.length > most ? refuse(`Enter at most ${most} ${what}.`) : list;
}

// Addresses inside a company, on one computer or kept for special use can't be an AI company's servers.
const NOT_PUBLIC = /^(0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(1[6-9]|2\d|3[01])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|^(22[4-9]|2[3-5]\d)\./;

function readRange(text: string) {
  const range = parseCidr(text) ?? refuse(`"${text.slice(0, 60)}" isn't an address or a range such as 160.79.104.0/21.`);
  if (range.prefix < WIDEST[range.family]) refuse(`${range.text} is too wide. Use /${WIDEST[range.family]} or smaller.`);
  if (range.family === "ipv4" ? NOT_PUBLIC.test(range.network) : !/^[23]/.test(range.network)) refuse(`${range.text} isn't a public address.`);
  return range.text;
}

export function readMcpAppDetails(input: Record<string, unknown>): McpAppDetails {
  const name = typeof input.name === "string" ? input.name.trim().replace(/\s+/g, " ") : "";
  // People read this name on the screen where they allow the app, so nothing that can disguise it.
  if (name.length < 2 || name.length > 60 || !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .,&()'+-]*$/u.test(name)) refuse("Enter a name of 2 to 60 letters and numbers.");
  if (typeof input.isActive !== "boolean" || typeof input.loopback !== "boolean") refuse("Choose on or off.");
  const { isActive, loopback } = input as { isActive: boolean; loopback: boolean };
  const clientIdRule = input.clientIdRule === "EXACT" || input.clientIdRule === "UNDER" ? input.clientIdRule : refuse("Choose how the identity address is matched.");
  const clientId = typeof input.clientId === "string" ? input.clientId.trim() : "";
  const identity = siteOf(clientId) ?? refuse("The identity address must be a full https address of the app's own website, without patterns, ports or a question mark.");
  if (clientIdRule === "EXACT" && identity.url.pathname === "/") refuse("The identity address must name one page, not a whole website.");
  if (clientIdRule === "UNDER" && !clientId.endsWith("/")) refuse("An identity address that covers everything under it must end with a slash.");
  if (clientIdRule === "UNDER" && loopback) refuse("An app on the person's own computer needs one exact identity address.");
  const redirectUris = readList(input.redirectUris, MAX_RETURN_ADDRESSES, "return addresses");
  for (const address of redirectUris) {
    const back = siteOf(address) ?? refuse(`"${address.slice(0, 80)}" isn't a full https address. Patterns, ports and question marks aren't allowed.`);
    if (back.url.pathname === "/") refuse(`"${address.slice(0, 80)}" must be the exact return address, not a whole website.`);
    if (clientIdRule === "UNDER" && back.site !== identity.site) refuse("With an identity address that covers a whole website, people can be sent back only to that same website.");
  }
  if (!redirectUris.length && !loopback) refuse("Enter at least one return address, or choose that the app runs on the person's own computer.");
  const addressRanges = [...new Set(readList(input.addressRanges, MAX_ADDRESS_RANGES, "address ranges").map(readRange))];
  return { name, clientId, clientIdRule, redirectUris, loopback, addressRanges, isActive };
}
