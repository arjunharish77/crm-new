import { runWithTenantContext } from "@/lib/db/tenant-context";
import { formatPhone, phoneKey, type CountryCode } from "@/lib/phone";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { callerLeadOwner } from "@/lib/server/telephony-agents";
import { authorizeSecretTelephonyUrl, parseCallUpdateRequest, readPayloadField, type SecretUrlRefusal } from "@/lib/server/telephony-call-updates";
import { normalizeCallUpdateFieldMap, normalizeUserAgentMappings } from "@/lib/telephony-config";

// Inbound routing lookup (sticky agent). When a call lands on a landing number, the dialler asks
// which agent should take it. Owner decision 2026-12-13: when the caller is a lead, answer with that
// lead's owner only; availability and calls in progress are not considered (the dialler handles a
// busy or unanswered agent itself); when there is no lead, answer "not found" and route nobody.
// Read-only: nothing is created or changed, so a retried lookup is harmless.

export type InboundRoutingNotFound = "LEAD_NOT_FOUND" | "NO_OWNER" | "MULTIPLE_OWNERS" | "OWNER_INACTIVE" | "OWNER_HAS_NO_PHONE";

export type InboundRoutingAnswer =
  | {
      found: true; routedBy: "lead-owner"; agentPhone: string; agentPhoneE164: string; agentPhoneDigits: string;
      agentId: string; agentName: string; leadId: string;
    }
  | { found: false; reason: InboundRoutingNotFound };

export type InboundRoutingResult =
  | { ok: true; answer: InboundRoutingAnswer }
  | { ok: false; reason: SecretUrlRefusal | "BAD_BODY" | "CALLER_MISSING" };

const CALLER_FIELDS = ["caller", "callerNumber", "phoneNumber", "phone", "from"];

function firstValue(payload: Record<string, unknown>, names: string[]): string | null {
  for (const name of names) {
    const value = readPayloadField(payload, name);
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

const phoneIn = (value: string, format: "E164" | "DIGITS" | "NATIONAL", country: CountryCode) => {
  try { return formatPhone(value, format, country); } catch { return ""; }
};

// The owner every live lead with this number shares (callerLeadOwner, shared with the attribution of
// calls the dialler names no agent for, so the two can't disagree). Only the digits are compared, as
// the call updates and the popup do. Leads without an owner are ignored when another lead has one.
export async function routeCallerToLeadOwner(tenantId: string, config: Record<string, unknown>, callerE164: string, country: CountryCode): Promise<InboundRoutingAnswer> {
  const lead = await callerLeadOwner(tenantId, callerE164);
  if (!lead.found) return lead;
  if (!lead.ownerActive) return { found: false, reason: "OWNER_INACTIVE" };

  // The owner's own phone: their Agents-table row, else their profile phone. Never the workspace's
  // default agent phone, which would send the caller to someone else.
  const mapping = normalizeUserAgentMappings(config.userAgentMappings).find((row) => row.userId === lead.ownerId);
  const rawPhone = mapping?.phoneNumber || String(lead.ownerPhone ?? "").trim();
  const e164 = rawPhone ? phoneIn(rawPhone, "E164", country) : "";
  const agentId = mapping?.agentId ?? "";
  if (!e164 && !agentId) return { found: false, reason: "OWNER_HAS_NO_PHONE" };
  return {
    found: true,
    routedBy: "lead-owner",
    agentPhone: e164 ? phoneIn(e164, "NATIONAL", country) : "",
    agentPhoneE164: e164,
    agentPhoneDigits: e164 ? phoneIn(e164, "DIGITS", country) : "",
    agentId,
    agentName: String(lead.ownerName ?? ""),
    leadId: lead.leadId,
  };
}

export async function lookupInboundRouteForSetting(input: { settingId: string; token: string; method: string; contentType: string; rawBody: string; query: URLSearchParams }): Promise<InboundRoutingResult> {
  const authorized = await authorizeSecretTelephonyUrl(input.settingId, input.token, "telephony-routing");
  if (!authorized.ok) return authorized;
  const { setting } = authorized;
  const payload = parseCallUpdateRequest(input);
  if (!payload) return { ok: false, reason: "BAD_BODY" };
  return runWithTenantContext({ tenantId: setting.tenantId, userId: null, roleId: null }, async () => {
    const config = setting.config ?? {};
    // The dialler's own name for the caller (Call updates > Field names > From number) works too.
    const fromName = normalizeCallUpdateFieldMap(config.callUpdateFieldMap).from;
    const caller = firstValue(payload, [...CALLER_FIELDS, fromName]);
    const country = await getTenantPhoneCountry(setting.tenantId);
    const callerE164 = caller ? phoneKey(caller, country) : null;
    if (!callerE164) return { ok: false as const, reason: "CALLER_MISSING" as const };
    return { ok: true as const, answer: await routeCallerToLeadOwner(setting.tenantId, config, callerE164, country) };
  });
}

// For tests and the doc: the plain-text reply is only the agent's 10-digit number (empty when none).
export function routingAnswerText(answer: InboundRoutingAnswer): string {
  return answer.found ? answer.agentPhone : "";
}
