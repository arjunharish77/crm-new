import { NextResponse, type NextRequest } from "next/server";
import { SIGN_IN_LINK_PATH, STAFF_PATH } from "@/lib/portals/staff-access";
import { LANGUAGE_CODE } from "@/lib/portals/text";
import type { PortalHost } from "./hosts";

// What a portal's own web address answers. It reaches the portal's pages, its own API and its files, and nothing of
// the CRM: every other path is just a page the portal doesn't have.

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const FILES: Record<string, string> = { "/robots.txt": "robots", "/sitemap.xml": "sitemap", "/favicon.ico": "favicon", "/signout": "signout" };
const GATEWAYS = "https://api.razorpay.com https://secure.payu.in https://test.payu.in https://checkout.stripe.com https://api.juspay.in https://sandbox.juspay.in https://payments.cashfree.com https://payments-test.cashfree.com";

export function portalPolicy(options: { analytics?: boolean } = {}): string {
  const stats = options.analytics !== false;
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${process.env.NODE_ENV === "production" ? "" : " 'unsafe-eval'"}${stats ? " https://www.googletagmanager.com https://connect.facebook.net" : ""}`,
    "style-src 'self' 'unsafe-inline'", `img-src 'self' data: blob: https://i.ytimg.com https://i.vimeocdn.com${stats ? " https://www.google-analytics.com https://www.googletagmanager.com https://www.facebook.com" : ""}`, "font-src 'self' data:", "media-src 'self'",
    `connect-src 'self'${process.env.NODE_ENV === "production" ? "" : " ws:"}${stats ? " https://www.google-analytics.com https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com https://www.facebook.com" : ""}`,
    "frame-src https://www.youtube-nocookie.com https://player.vimeo.com", "frame-ancestors 'none'", "base-uri 'none'", `form-action 'self' ${GATEWAYS}`, "object-src 'none'",
  ].join("; ");
}
const guard = (response: NextResponse, requestId: string) => {
  response.headers.set("Content-Security-Policy", portalPolicy());
  response.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  response.headers.set("x-request-id", requestId);
  return response;
};
const nothing = (requestId: string, json: boolean) => guard(json ? NextResponse.json({ code: "NOT_FOUND", message: "This isn't here." }, { status: 404, headers: { "Cache-Control": "no-store" } }) : new NextResponse(null, { status: 404 }), requestId);

export function portalProxy(request: NextRequest, host: PortalHost, requestId: string): NextResponse {
  const { pathname, searchParams } = request.nextUrl, headers = new Headers(request.headers);
  headers.set("x-request-id", requestId);
  const to = (path: string) => { const url = request.nextUrl.clone(); url.pathname = path; return guard(NextResponse.rewrite(url, { request: { headers } }), requestId); };
  const reading = request.method === "GET" || request.method === "HEAD";
  if (pathname.startsWith("/api/")) {
    // Every page asks once whether browser errors are reported; for a portal's visitors they aren't.
    if (pathname === "/api/client-config" && reading) return guard(NextResponse.json({ sentryDsn: null, environment: "portal", release: null }, { headers: { "Cache-Control": "private, max-age=86400" } }), requestId);
    if (!pathname.startsWith("/api/portal/")) return nothing(requestId, true);
    // Browsers say where a request comes from; another site can't act for somebody who is signed in here.
    if (MUTATING.has(request.method) && ["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") ?? "")) return guard(NextResponse.json({ message: "Cross-site request blocked" }, { status: 403 }), requestId);
    return guard(NextResponse.next({ request: { headers } }), requestId);
  }
  if (!reading) {
    // Some payment companies send the person back with a form (POST): shown as the same page, nothing in it is believed.
    if (pathname === "/pay/return" && request.method === "POST") { const url = new URL(`https://${host.hostname}${request.nextUrl.port ? `:${request.nextUrl.port}` : ""}/pay/return`); url.search = request.nextUrl.search; return guard(new NextResponse(null, { status: 303, headers: { Location: `${url.pathname}${url.search}` } }), requestId); }
    // Server actions aren't used on these pages.
    return nothing(requestId, true);
  }
  // Several addresses may lead here; one is the portal's own. Where somebody comes back from paying stays as it is.
  if (!host.isMain && host.mainHostname && host.mainHostname !== host.hostname && !pathname.startsWith("/pay/") && !pathname.startsWith("/assets/")) {
    const port = request.headers.get("host")?.match(/:(\d+)$/)?.[1], protocol = /(?:^|\.)localhost$/.test(host.hostname) ? request.nextUrl.protocol : "https:";
    return guard(NextResponse.redirect(`${protocol}//${host.mainHostname}${port ? `:${port}` : ""}${pathname}${request.nextUrl.search}`, 302), requestId);
  }
  if (FILES[pathname]) return to(`/api/portal/${FILES[pathname]}`);
  const asset = /^\/assets\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
  if (asset) return to(`/api/portal/assets/${asset[1]}`);
  const response = to(`/portal-site${pathname === "/" ? "" : pathname}`), language = searchParams.get("lang");
  // A key stands behind the # here: nothing of the address goes on to anywhere, and nobody keeps the page.
  if (pathname === `/${SIGN_IN_LINK_PATH}` || pathname === `/${STAFF_PATH}`) { response.headers.set("Referrer-Policy", "no-referrer"); response.headers.set("Cache-Control", "no-store"); }
  if (language && LANGUAGE_CODE.test(language)) response.cookies.set("portal_lang", language, { path: "/", maxAge: 31536000, sameSite: "lax", secure: true });
  return response;
}
