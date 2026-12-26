import { getActingUserById } from "@/lib/server/acting-user";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { assertPersonMayUseMcp } from "@/lib/server/mcp/access";
import { exchangeSignInCode, renewPasses, revokeByPass, type McpPasses, type PassRefusal } from "@/lib/server/mcp/connections";
import { isDirectRequest, NO_STORE, readAtMost, withinAddressLimit } from "@/lib/server/mcp/http";

const oauthError = (error: string, status = 400, headers: Record<string, string> = {}) => Response.json({ error }, { status, headers: { ...NO_STORE, ...headers } });
const MAX_BODY = 10_000;

async function readForm(request: Request) {
  if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(request.headers.get("content-type") ?? "")) return null;
  const text = await readAtMost(request, MAX_BODY);
  if (text === null) return null;
  const form = new URLSearchParams(text);
  // The same name twice is how two readers of one request are made to disagree (RFC 6749 §3.2).
  return new Set(form.keys()).size === [...form.keys()].length ? form : null;
}

async function mayUse(tenantId: string, userId: string, appId: string) {
  await assertPersonMayUseMcp(await getActingUserById(userId), tenantId, appId, { at: "PASS" });
}

/** The pass endpoint: a sign-in code or a renewal pass for new passes. Its answers never say why not. */
export async function answerToken(request: Request): Promise<Response> {
  if (!isDirectRequest(request)) return oauthError("invalid_request", 403);
  const limit = await withinAddressLimit(request, "token", 600);
  if (!limit.allowed) return oauthError("temporarily_unavailable", 429, { "Retry-After": String(limit.resetSeconds) });
  const form = await readForm(request);
  if (!form) return oauthError("invalid_request");
  try {
    const grant = form.get("grant_type");
    let answer: McpPasses | PassRefusal;
    if (grant === "authorization_code") {
      answer = await exchangeSignInCode({ code: form.get("code"), verifier: form.get("code_verifier"), redirectUri: form.get("redirect_uri"), clientId: form.get("client_id"), resource: form.get("resource") }, mayUse);
    } else if (grant === "refresh_token") {
      answer = await renewPasses({ pass: form.get("refresh_token"), clientId: form.get("client_id"), resource: form.get("resource") }, mayUse);
    } else {
      return oauthError("unsupported_grant_type");
    }
    if ("refused" in answer) {
      // For us, not for the app: a reused code or pass is worth seeing.
      logEvent(answer.refused === "REUSED" ? "warn" : "info", "MCP pass refused", { grant, why: answer.refused });
      // "invalid_grant" makes the app throw its pass away, so not for a pause.
      return answer.refused === "PAUSED" ? oauthError("temporarily_unavailable", 503, { "Retry-After": "300" }) : oauthError("invalid_grant");
    }
    return Response.json({ access_token: answer.accessToken, token_type: "Bearer", expires_in: answer.expiresIn, refresh_token: answer.renewToken }, { headers: NO_STORE });
  } catch (error) {
    logEvent("error", "MCP pass endpoint failed", errorDetail(error));
    return oauthError("server_error", 500);
  }
}

/** An app gives up a pass (RFC 7009): always the same answer, also for a pass that never existed. */
export async function answerRevoke(request: Request): Promise<Response> {
  if (!isDirectRequest(request)) return oauthError("invalid_request", 403);
  const limit = await withinAddressLimit(request, "token", 600);
  if (!limit.allowed) return oauthError("temporarily_unavailable", 429, { "Retry-After": String(limit.resetSeconds) });
  const form = await readForm(request);
  if (!form) return oauthError("invalid_request");
  try {
    await revokeByPass(form.get("token"));
  } catch (error) {
    logEvent("error", "MCP revoke failed", errorDetail(error));
    return oauthError("server_error", 503);
  }
  return new Response(null, { status: 200, headers: NO_STORE });
}
