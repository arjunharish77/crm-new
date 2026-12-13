import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { parseCallUpdateRequest, simulateCallUpdate } from "@/lib/server/telephony-call-updates";
import { getTelephonySettingsForTenant } from "@/lib/server/telephony-settings";

const MAX_PAYLOAD_BYTES = 64 * 1024;

const CONTENT_TYPES: Record<string, string> = { json: "application/json", form: "application/x-www-form-urlencoded", query: "query" };

// Runs a pasted provider payload through the real parse, field-mapping and status-mapping code
// with the draft mappings, and says what the real endpoint would do. It writes nothing.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    if (!hasIntegrationsAccess(user)) return forbidden("You don't have permission to manage telephony settings");
    if (!user.tenantId) return badRequest("A workspace is required");
    await assertTenantModule(user, "TELEPHONY");
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    const raw = typeof body?.payload === "string" ? body.payload : body?.payload && typeof body.payload === "object" ? JSON.stringify(body.payload) : "";
    if (!raw.trim()) return badRequest("Paste a sample payload to check.");
    if (Buffer.byteLength(raw) > MAX_PAYLOAD_BYTES) return badRequest("The sample payload is too large.");
    const requested = String(body?.contentType ?? "json").toLowerCase();
    const contentType = CONTENT_TYPES[requested] ?? requested;
    const query = contentType === "query" ? new URLSearchParams(raw.trim().replace(/^[^?]*\?/, "")) : new URLSearchParams();
    const parsed = parseCallUpdateRequest({
      method: contentType === "query" ? "GET" : "POST",
      contentType: contentType === "query" ? "" : contentType,
      rawBody: contentType === "query" ? "" : raw,
      query,
    });
    if (!parsed) return badRequest("That payload isn't JSON, a form body or a query string.");
    const settings = await getTelephonySettingsForTenant(user) as { config?: Record<string, unknown> };
    const draft = body?.config && typeof body.config === "object" && !Array.isArray(body.config) ? body.config as Record<string, unknown> : {};
    const config = { ...(settings.config ?? {}), ...(draft.userAgentMappings !== undefined ? { userAgentMappings: draft.userAgentMappings } : {}) };
    const result = await simulateCallUpdate(user.tenantId, parsed, { config, fieldMap: draft.callUpdateFieldMap, statusMappings: draft.callStatusMappings });
    return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to check the call update", error);
  }
}
