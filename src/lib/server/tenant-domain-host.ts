import { NextResponse, type NextRequest } from "next/server";
import { queryOneAsSystem } from "@/lib/db/query";
import { mayBeClientHostname } from "./client-hostnames";
import { verifyAuthToken } from "./auth";
import { checkBrandingDns } from "./tenant-branding-dns";
import { findBrandingByHostname, findPublicBrandingByKey, findPublicFormTenant } from "./tenant-branding-read";
import { isPlatformHostname, requestHostname } from "./tenant-branding-rules";

export async function tenantForCustomHost(request: Request) {
  const hostname = requestHostname(request);
  if (isPlatformHostname(hostname)) return null;
  if (process.env.TENANT_CUSTOM_DOMAINS_ENABLED !== "true") return null;
  if (!(await mayBeClientHostname(hostname))) return null;
  const row = await findBrandingByHostname(hostname);
  return row && await checkBrandingDns(row, true) ? row : null;
}

const AUTH_ENTRY = new Set(["/api/auth/login", "/api/auth/logout", "/api/auth/forgot-password", "/api/auth/reset-password", "/api/auth/mfa/verify", "/api/auth/change-expired-password"]);

// This is an additional host boundary. Every existing session, RBAC and record-scope guard
// still runs in the route; a hostname never grants access or supplies an authenticated tenant.
export async function guardTenantHostname(request: NextRequest): Promise<NextResponse | null> {
  if (isPlatformHostname(requestHostname(request))) return null;
  const binding = await tenantForCustomHost(request);
  const fail = (message: string, status = 404) => NextResponse.json({ code: "USER_MESSAGE", message }, { status, headers: { "Cache-Control": "no-store" } });
  if (!binding) return fail("This workspace address is not connected.", 421);
  const path = request.nextUrl.pathname;
  if (path === "/") return NextResponse.redirect(new URL("/login", request.url));
  if (path.startsWith("/platform-admin") || path.startsWith("/voice-bot/")) return fail("Use the platform address for this page.");
  if (path === "/api/health" || AUTH_ENTRY.has(path)) return null;
  if (path.startsWith("/api/public/branding/")) {
    if (path === "/api/public/branding/health") return null;
    const key = path.split("/")[4];
    if (key !== binding.publicKey) return fail("Branding not found");
    return null;
  }
  if (path === "/api/public/branding" || path === "/api/public/help") return null;
  // The public page shell can render its normal unavailable state. Its data/submit routes
  // below enforce the saved form binding before any form details are returned.
  if (/^\/(?:f|public-form)\/[^/]+\/?$/.test(path)) return null;
  const formPath = path.match(/^\/api\/public\/forms\/([^/]+)(?:\/(?:submit|progress))?\/?$/);
  if (formPath) {
    let identifier: string;
    try { identifier = decodeURIComponent(formPath[1]); } catch { return fail("Form not found"); }
    const form = await findPublicFormTenant(identifier);
    return form?.tenantId === binding.tenantId ? null : fail("Form not found");
  }
  if (path.startsWith("/api/") && !path.startsWith("/api/auth/") && !path.startsWith("/api/public/")) {
    // External API keys, provider callbacks and internal service signatures keep their canonical
    // addresses. They do not become browser sessions on a tenant domain.
    if (/^\/api\/(?:v1|scim|internal)(?:\/|$)/.test(path) || /^\/api\/(?:integrations\/(?:inbound|telephony\/(?:webhook|plivo|routing))|communications\/webhooks)(?:\/|$)/.test(path)) return fail("Use the platform API address for this integration.");
  } else if (path.startsWith("/api/public/")) return fail("Use the original public link.");

  const bearer = request.headers.get("authorization");
  const tokens = new Set([bearer?.startsWith("Bearer ") ? bearer.slice(7) : null, request.cookies.get("token")?.value].filter((token): token is string => !!token));
  // Some existing helpers use the cookie without receiving Request. Check both credentials
  // so a matching bearer cannot conceal a foreign cookie (or the reverse).
  for (const token of tokens) {
    const payload = await verifyAuthToken(token);
    if (!payload?.sub) continue;
    const member = await queryOneAsSystem<{ tenantId: string }>(`select "tenantId" from "User" where id=$1 and "deletedAt" is null and coalesce(status,'ACTIVE')='ACTIVE'`, [payload.sub]);
    if (member?.tenantId === binding.tenantId) continue;
    if (path === "/login") continue;
    if (path.startsWith("/api/")) return fail("This account belongs to a different workspace. Sign out and use the correct workspace address.", 403);
    const login = new URL("/login", request.url);
    login.searchParams.set("workspaceMismatch", "1");
    return NextResponse.redirect(login);
  }
  return null; // The existing page/API guard handles missing or invalid sessions.
}

export async function publicBrandingForRequest(request: Request) {
  if (!isPlatformHostname(requestHostname(request))) return tenantForCustomHost(request);
  const key = new URL(request.url).searchParams.get("workspace");
  return key ? findPublicBrandingByKey(key) : null;
}
