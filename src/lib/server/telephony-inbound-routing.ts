import { query } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { formatPhone, phoneKey, type CountryCode } from "@/lib/phone";
import { getTenantPhoneCountry } from "@/lib/server/phone";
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

type OwnerRow = { leadId: string; ownerId: string | null; ownerActive: boolean | null; ownerName: string | null; ownerPhone: string | null };

// The owner every live lead with this number shares. Only the digits are compared, as the call
// updates and the popup do. Leads without an owner are ignored when another lead has one.
export async function routeCallerToLeadOwner(tenantId: string, config: Record<string, unknown>, callerE164: string, country: CountryCode): Promise<InboundRoutingAnswer> {
  const digits = callerE164.replace(/\D/g, "");
  const rows = await query<OwnerRow>(
    `select l.id::text as "leadId", l."ownerId"::text as "ownerId",
            (u.status = 'ACTIVE' and u."deletedAt" is null) as "ownerActive", u.name as "ownerName", u.phone as "ownerPhone"
       from "Lead" l
       left join "User" u on u.id::text = l."ownerId"::text and u."tenantId"::text = l."tenantId"::text
      where l."tenantId" = $1 and l."deletedAt" is null and regexp_replace(coalesce(l.phone, ''), '\\D', '', 'g') = $2
      order by l."updatedAt" desc
      limit 20`,
    [tenantId, digits],
  );
  if (!rows.length) return { found: false, reason: "LEAD_NOT_FOUND" };
  const owned = rows.filter((row) => row.ownerId);
  if (!owned.length) return { found: false, reason: "NO_OWNER" };
  if (new Set(owned.map((row) => row.ownerId)).size > 1) return { found: false, reason: "MULTIPLE_OWNERS" };
  const lead = owned[0];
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
