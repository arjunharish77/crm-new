import { randomUUID } from "crypto";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { reportError } from "@/lib/server/error-reporting";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { requestHostname } from "@/lib/server/tenant-branding-rules";
import { resolveMcpPerson, type McpCaller } from "@/lib/server/mcp/access";
import { resolveMcpAgent } from "@/lib/server/mcp/agents";
import { mcpAddress, mcpIssuer, mcpResourceMetadataAddress } from "@/lib/server/mcp/address";
import { countMcpRequest } from "@/lib/server/mcp/limits";
import { McpRefusedError } from "@/lib/server/mcp/refused";
import { isAgentKey } from "@/lib/server/mcp/secrets";

export const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" } as const;

/**
 * Is this request at one of the CRM's own addresses, and not from a web page? AI apps call from their
 * servers or the person's computer, without an Origin. A page that sends one is a browser being used to
 * reach us (DNS rebinding, a script on another site): refused before anything is read.
 */
export function isDirectRequest(request: Request) {
  const own = new Set([new URL(mcpAddress()).hostname, new URL(mcpIssuer()).hostname]);
  if (!own.has(requestHostname(request))) return false;
  const origin = request.headers.get("origin");
  return !origin || origin === new URL(mcpIssuer()).origin;
}

/** A plain ceiling per address, before a pass is known. Hosted AI apps share few addresses, so it is high. */
export async function withinAddressLimit(request: Request, area: string, limit: number) {
  const ip = clientIpFromHeaders(request.headers) ?? "unknown";
  return checkRateLimit({ key: `mcp-${area}:ip:${ip}`, limit, windowSeconds: 60 });
}

/** The body as text, or null as soon as it is longer than allowed: a length that isn't stated is found out by reading. */
export async function readAtMost(request: Request, maxBytes: number) {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts).toString("utf8");
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
}

/** MCP's own error shape, so AI apps show the words. No id: the request may not have been read. */
export function mcpError(status: number, message: string, headers: Record<string, string> = {}) {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }, { status, headers: { ...NO_STORE, ...headers } });
}

function bearer(request: Request) {
  const match = /^Bearer ([^\s,]{1,200})$/i.exec(request.headers.get("authorization") ?? "");
  return match?.[1] ?? null;
}

/** The whole life of one MCP request: door, person, limit, then `serve`. */
export async function answerMcp(request: Request, serve: (request: Request, caller: McpCaller) => Promise<Response>): Promise<Response> {
  const challenge = { "WWW-Authenticate": `Bearer resource_metadata="${mcpResourceMetadataAddress()}"` };
  try {
    if (!isDirectRequest(request)) return mcpError(403, "This address can't be used from here.");
    // A pass in the address would end up in logs and histories; only the header counts.
    const door = await withinAddressLimit(request, "door", 3_000);
    if (!door.allowed) return mcpError(429, "Too many requests. Wait a minute and try again.", { "Retry-After": String(door.resetSeconds) });
    const pass = bearer(request);
    if (!pass) return mcpError(401, "Sign in to the CRM to use it here.", challenge);
    const ip = clientIpFromHeaders(request.headers);
    const caller = isAgentKey(pass) ? await resolveMcpAgent(pass, ip) : await resolveMcpPerson(pass, ip);
    return await runWithTenantContext({ tenantId: caller.tenantId, userId: caller.user.id, roleId: caller.user.roleId ?? null }, async () => {
      await countMcpRequest(caller);
      const response = await serve(request, caller);
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    });
  } catch (error) {
    if (error instanceof McpRefusedError) {
      return mcpError(error.status, error.message, {
        ...(error.status === 401 ? { "WWW-Authenticate": `${challenge["WWW-Authenticate"]}, error="invalid_token"` } : {}),
        ...(error.retryAfterSeconds ? { "Retry-After": String(error.retryAfterSeconds) } : {}),
      });
    }
    const reference = randomUUID().slice(0, 8);
    logEvent("error", "MCP request failed", { reference, ...errorDetail(error) });
    reportError(error, { reference });
    return mcpError(500, `The CRM couldn't answer. Reference: ${reference}.`);
  }
}
