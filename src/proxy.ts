import { NextResponse, type NextRequest } from "next/server";
import { mayBeClientHostname } from "@/lib/server/client-hostnames";
import { overSignedOutCeiling } from "@/lib/server/signed-out-ceiling";
import { isPlatformHostname, requestHostname } from "@/lib/server/tenant-branding-rules";

// Writes from another web page (CSRF). A signed-in person is known by the session cookie, which the
// browser sends by itself; no route asks for anything else. So this check, with the cookie's
// SameSite=Lax, is the defence against a page elsewhere that makes the person's browser send a
// write: it is not an extra layer, and a route added under /api is covered only because it runs here
// (this file is Next.js 16's name for middleware).
//
// The rule (audit of January 2027, AUTH-02 and AUTH-22): a POST, PUT, PATCH or DELETE to /api is let
// through only when the browser says it comes from this very address (`Sec-Fetch-Site: same-origin`)
// or from the person themselves (`none`). `same-site` is refused like `cross-site`: another
// subdomain of the same domain (a client's own website beside its CRM address, a portal, a forgotten
// host) is another origin, and SameSite=Lax does not stop it. Without the header (browsers from
// before 2023, and programs that are not browsers) the write passes only when `Origin` is missing
// or is this address; a program that is not a browser carries no cookie of a victim.
//
// The paths exempted below are meant to be written to from elsewhere, and none of them takes the
// session cookie as proof: provider callbacks (a token in the address, a signature), SCIM and the
// external API /api/v1 (keys), and /api/public/* (forms embedded on a client's own website, see
// EmbedCodeDialog.tsx, lead push, booking pages, payment companies' messages, unsubscribe links,
// signed downloads). Other addresses called by servers (Plivo, the signed inbound webhooks, the
// timed jobs, /api/internal) are not exempt and need not be: those callers send neither header.
// /oauth/* and /mcp are outside /api and are not checked here; a portal's own address is handled
// by the portal proxy, which refuses both values too.
const EXEMPT_PREFIXES = ["/api/communications/webhooks", "/api/scim/", "/api/public/", "/api/v1/"];

function isExempt(pathname: string) {
  if (pathname === "/api/integrations/telephony/webhook" || pathname.startsWith("/api/integrations/telephony/webhook/")) return true;
  // The dialler's inbound routing lookup (secret URL, server to server).
  if (pathname.startsWith("/api/integrations/telephony/routing/u/")) return true;
  return EXEMPT_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(prefix));
}

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// For a request without Sec-Fetch-Site: no Origin (not a browser), or the Origin is the address the
// browser used. Behind the web server request.url is the app's inner address, so that address is read
// from Host and X-Forwarded-Proto (Caddy sets it; Next.js fills it in when nothing did).
function originIsOwn(request: NextRequest) {
  const origin = request.headers.get("origin");
  if (origin === null) return true;
  const host = request.headers.get("host") || request.nextUrl.host;
  const protocol = request.headers.get("x-forwarded-proto")?.split(",")[0].trim() || request.nextUrl.protocol.replace(/:$/, "");
  return origin === `${protocol}://${host}`;
}

// Pages that need a signed-in user. Without the session cookie, the request goes to /login with
// ?from= so the user comes back here after signing in (UI/UX plan B16). This used to live in a
// second proxy.ts at the project root, which Next.js never ran (with a src/ directory only
// src/proxy.ts runs), so the redirect and the return link were both silently off. The cookie's
// validity is still checked by each API route; an expired cookie reaches the page, whose first
// API call gets 401 and goes to /login with ?from= (lib/api.ts).
const SIGNED_IN_PREFIXES = ["/dashboard", "/platform-admin"];

function pageRedirect(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (pathname === "/register" || pathname.startsWith("/register/")) {
    return NextResponse.redirect(new URL("/login", request.url));
  }
  const needsSignIn = SIGNED_IN_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  if (needsSignIn && !request.cookies.get("token")?.value) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("from", `${pathname}${search}`);
    return NextResponse.redirect(loginUrl);
  }
  return null;
}

// Round-2 plan O5: every API request gets an id (a caller's own x-request-id is kept when it
// looks like one). It's passed to the route (logs, Sentry, the "reference" in error replies) and
// returned in the x-request-id response header.
function requestIdFor(request: NextRequest) {
  const supplied = request.headers.get("x-request-id");
  return supplied && /^[A-Za-z0-9._-]{8,64}$/.test(supplied) ? supplied : crypto.randomUUID();
}

function continueWithRequestId(request: NextRequest, requestId: string) {
  const headers = new Headers(request.headers);
  headers.set("x-request-id", requestId);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set("x-request-id", requestId);
  return response;
}

function platformProxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (!pathname.startsWith("/api/")) {
    return pageRedirect(request) ?? NextResponse.next();
  }
  const requestId = requestIdFor(request);
  if (!MUTATING_METHODS.has(request.method) || isExempt(pathname)) {
    return continueWithRequestId(request, requestId);
  }

  const fetchSite = request.headers.get("sec-fetch-site");
  const fromHere = fetchSite === null ? originIsOwn(request) : fetchSite === "same-origin" || fetchSite === "none";
  if (!fromHere) {
    const blocked = NextResponse.json({ message: "Cross-site request blocked" }, { status: 403 });
    blocked.headers.set("x-request-id", requestId);
    return blocked;
  }

  return continueWithRequestId(request, requestId);
}

// What the CRM's own address had before portals came: the rest of its paths go straight through.
const CRM_PATHS = ["/api", "/dashboard", "/platform-admin", "/register", "/f", "/public-form"];
const CRM_PAGES = new Set(["/", "/login", "/forgot-password", "/reset-password"]);
const isCrmPath = (pathname: string) => CRM_PAGES.has(pathname) || CRM_PATHS.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));

export async function proxy(request: NextRequest) {
  const hostname = requestHostname(request), isOurs = isPlatformHostname(hostname);
  // First, so that a flood costs no look-up. A made-up name in Host gets the usual ceiling, not a client's higher one.
  const clientSite = !isOurs && process.env.TENANT_CUSTOM_DOMAINS_ENABLED === "true" && await mayBeClientHostname(hostname);
  const refused = await overSignedOutCeiling(request, clientSite);
  if (refused) { refused.headers.set("x-request-id", requestIdFor(request)); return refused; }
  if (process.env.TENANT_CUSTOM_DOMAINS_ENABLED !== "true" && isOurs) return isCrmPath(request.nextUrl.pathname) ? platformProxy(request) : NextResponse.next();
  return import("@/lib/server/tenant-domain-host").then(async ({ guardTenantHostname }) => {
    try {
      if (!isOurs) {
        const [{ portalForHostname }, { portalProxy }] = await Promise.all([import("@/lib/server/portals/hosts"), import("@/lib/server/portals/proxy")]);
        const portal = await portalForHostname(hostname);
        if (portal) return portalProxy(request, portal, requestIdFor(request));
      }
      if (!isCrmPath(request.nextUrl.pathname)) return NextResponse.next();
      return await guardTenantHostname(request) ?? platformProxy(request);
    } catch { return NextResponse.json({ message: "The workspace address could not be verified. Try again shortly." }, { status: 503, headers: { "Cache-Control": "no-store" } }); }
  });
}

export const config = {
  // Everything but the app's own built files: on a portal's address any path may be a page of it.
  matcher: ["/((?!_next/static|_next/image).*)"],
};
