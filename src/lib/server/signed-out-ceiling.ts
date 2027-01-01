import { NextResponse, type NextRequest } from "next/server";
import { clientIpFromHeaders, connectionOf } from "@/lib/server/client-ip";
import { logEvent } from "@/lib/server/logger";

// One high ceiling for everybody who isn't signed in (ATK-08, audit of January 2027). The limits of the single
// features stay; this one holds back a flood of any address, before the request reaches the database.
//
// Counted in this process and not in Redis: there is one web container, a flood then costs Redis nothing, and it works
// when Redis is down. With several web processes each would count on its own, which is looser, never stricter.
// The count starts again every minute for everybody, so the list can't grow for longer than that.

/** Pages, forms, sign-in and everything else on the CRM's own addresses. High, because a college or an office shares one address. */
export const SIGNED_OUT_PER_MINUTE = 1_200;
/** A client's portal. Its visitors sign in with the portal's own cookie, which only the database can check, so the signed-in ones count here too. */
export const CLIENT_SITE_PER_MINUTE = 6_000;
/** Other companies' servers: one address speaks for many people, and a refused message may be lost. The busiest limit per connection is 6,000 (WhatsApp); these requests have those limits besides. */
export const SERVERS_PER_MINUTE = 12_000;

const WINDOW_MS = 60_000, MOST_KEYS = 100_000, MOST_LINES = 50;
let counts = new Map<string, number>(), windowEnds = 0, lines = 0;

// Providers' callbacks, keys (the API, SCIM), AI apps, and what mail programs and mail filters fetch for their people:
// opens, clicks, logos in emails and one-click unsubscribe.
const SERVER_PATHS = /^\/(?:api\/(?:communications\/webhooks|integrations\/telephony\/(?:webhook|plivo|routing\/u)|integrations\/inbound\/(?:leads|case-messages)|public\/(?:capture|portal-payments|voice-bot-audio|branding|comm\/unsubscribe|unsubscribe)|v1|scim)|mcp|oauth|t)\/|^\/(?:mcp|api\/integrations\/telephony\/webhook)$/;
// Files of public/ and the icons. They cost next to nothing, but a name that isn't there is a page ("not found"), so they have the high ceiling and not none.
const FILES = /^\/(?:(?:brand|help)\/)?[\w-]+\.(?:png|svg|webp|ico|js|webmanifest|txt)$/;

const isLoopback = (address: string) => address.startsWith("127.") || address === "0:0:0:0::/64";
// Nobody outside has such an address. IPv6 visitors all look like one when Docker passes them on over its own network.
const isInner = (address: string) => /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|f[cd][\da-f]{2}:)/.test(address);

/** The session a request really has: the signature is checked, so a made-up or old cookie counts as none. */
async function sessionOf(request: NextRequest): Promise<string | null> {
  const bearer = request.headers.get("authorization");
  const tokens = [request.cookies.get("token")?.value, bearer?.startsWith("Bearer ") ? bearer.slice(7) : null].filter((token): token is string => !!token && token.split(".").length === 3);
  if (!tokens.length) return null;
  const { verifyAuthToken } = await import("@/lib/server/auth");
  for (const token of tokens) {
    const payload = await verifyAuthToken(token);
    if (payload?.sub) return payload.sid ?? payload.sub;
  }
  return null;
}

/** The answer for a connection that is over its ceiling, or null. `clientSite`: the request is for a client's own web address. */
export async function overSignedOutCeiling(request: NextRequest, clientSite: boolean): Promise<NextResponse | null> {
  const { pathname } = request.nextUrl;
  const address = connectionOf(clientIpFromHeaders(request.headers) ?? "unknown").slice(0, 64);
  // Docker's health check, and the services beside this one. Caddy answers 404 to /api/internal from outside.
  if (isLoopback(address) || pathname.startsWith("/api/internal/")) return null;

  const session = await sessionOf(request);
  // A person's own limit (GENERAL_USER_LIMIT) is counted once the session was looked up; this holds for a session that was ended since.
  const [kind, limit]: [string, number] = session ? ["session", SERVERS_PER_MINUTE]
    : clientSite ? ["client-site", CLIENT_SITE_PER_MINUTE]
    : SERVER_PATHS.test(pathname) ? ["servers", SERVERS_PER_MINUTE]
    : FILES.test(pathname) ? ["files", SERVERS_PER_MINUTE]
    : isInner(address) || address === "unknown" ? ["inner", SERVERS_PER_MINUTE]
    : ["visitors", SIGNED_OUT_PER_MINUTE];

  const now = Date.now();
  if (now >= windowEnds) { counts = new Map(); windowEnds = now + WINDOW_MS; lines = 0; }
  const key = `${kind}|${session ?? address}`, count = (counts.get(key) ?? 0) + 1;
  // So many addresses in a minute: a limit per address no longer helps, and the memory is needed.
  if (count > 1 || counts.size < MOST_KEYS) counts.set(key, count);
  if (count <= limit) return null;

  // docs/runbooks/UNDER_ATTACK.md reads this line. One per connection and minute, and not without end.
  if (count === limit + 1 && lines < MOST_LINES) { lines += 1; logEvent("warn", "signed_out_ceiling", { address, kind, limit }); }
  const message = "Too many requests from your connection. Wait a minute, then try again.";
  const headers = { "Retry-After": String(Math.max(1, Math.ceil((windowEnds - now) / 1000))), "Cache-Control": "no-store" };
  return pathname.startsWith("/api/") ? NextResponse.json({ message }, { status: 429, headers }) : new NextResponse(message, { status: 429, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
}

/** Test hook. */
export function resetSignedOutCeilingForTests() { windowEnds = 0; }
