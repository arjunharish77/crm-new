import { query, queryOne } from "@/lib/db/query";
import { formatPhone, phoneKey, type CountryCode } from "@/lib/phone";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { normalizeUserAgentMappings } from "@/lib/telephony-config";
import { liveLead } from "@/lib/server/live-lead";

export type ResolvedAgent = { userId: string; name: string; email: string; phone: string; agentId: string };

const digits = (value: unknown) => String(value ?? "").replace(/\D/g, "");

// The agent behind a CRM user: the phone is their mapping row's number, else their profile phone,
// else the workspace default (empty strings fall through); agentId is the mapping's id or extension.
export async function resolveAgentForUser(tenantId: string, config: Record<string, unknown>, userId: string): Promise<ResolvedAgent> {
  const mapping = normalizeUserAgentMappings(config?.userAgentMappings).find((row) => row.userId === userId);
  const profile = await queryOne<{ name: string | null; email: string | null; phone: string | null }>(
    `select name, email, phone from "User" where id = $1 and "tenantId" = $2 limit 1`,
    [userId, tenantId],
  );
  return {
    userId,
    name: profile?.name ?? "",
    email: profile?.email ?? "",
    phone: mapping?.phoneNumber || String(profile?.phone ?? "").trim() || String(config?.defaultAgentNumber ?? "").trim(),
    agentId: mapping?.agentId ?? "",
  };
}

// ---- Who took a dialler call (22 Dec 2026 review: UNext / MCUBE) -------------------------------------
// Diallers name the agent in different fields and formats. MCUBE sends `emp_phone` with the national
// 10 digits (the number the CRM's routing answer gave it) while profile phones are stored in E.164, and
// it can't be changed on its side. So the agent is read from the configured field, else from the field
// names diallers commonly use; a number matches in any format; and nobody is guessed when it's unclear.

/** Field names diallers use for the agent, read when the configured field is absent or empty. */
export const AGENT_FIELD_ALIASES = ["emp_phone", "empPhone", "agent_phone", "agentPhone", "agent_number", "agentNumber"] as const;
const NOT_AN_AGENT = new Set(["", "0", "null", "undefined", "none", "na", "n/a", "-", "nil"]);

/** A usable agent key from a dialler value: trimmed, a SIP address reduced to its user part; junk is null. */
export function cleanAgentKey(value: unknown): string | null {
  if (value === null || value === undefined || typeof value === "object") return null;
  let key = String(value).trim();
  const sip = /^sips?:([^@;]+)/i.exec(key);
  if (sip) key = sip[1].trim();
  if (NOT_AN_AGENT.has(key.toLowerCase())) return null;
  return key.slice(0, 200);
}

/** The agent key in a dialler payload: the configured field first, then the common field names. */
export function agentKeyFromPayload(read: (field: string) => unknown, configuredField: string): string | null {
  const configured = cleanAgentKey(read(configuredField));
  if (configured) return configured;
  for (const field of AGENT_FIELD_ALIASES) {
    if (field === configuredField) continue;
    const alias = cleanAgentKey(read(field));
    if (alias) return alias;
  }
  return null;
}

const e164Of = (value: unknown, country: CountryCode) => {
  try { return phoneKey(value, country); } catch { return null; }
};
const nationalDigits = (e164: string, country: CountryCode) => {
  try { return digits(formatPhone(e164, "NATIONAL", country)); } catch { return ""; }
};

// The CRM user a dialler's agent id or number points to, or null when it doesn't clearly point to one:
// an Agents-table id or extension (exact, case-insensitive); else the number in E.164 for the workspace's
// country against Agents-table phones, then active users' profile phones. Two or more active users with
// the number, or only inactive ones, is no answer (never guessed). Short keys (extensions) only match ids.
export async function userIdForAgentKey(tenantId: string, config: Record<string, unknown>, agentKey: string, country?: CountryCode): Promise<string | null> {
  const key = cleanAgentKey(agentKey);
  if (!key) return null;
  const mappings = normalizeUserAgentMappings(config?.userAgentMappings);
  const activeIds = async (ids: string[]) => ids.length
    ? (await query<{ id: string }>(`select id from "User" where "tenantId" = $1 and id::text = any($2::text[]) and status = 'ACTIVE' and "deletedAt" is null`, [tenantId, ids])).map((row) => row.id)
    : [];
  const byAgentId = [...new Set(mappings.filter((row) => row.agentId && row.agentId.toLowerCase() === key.toLowerCase()).map((row) => row.userId))];
  if (byAgentId.length) {
    const active = await activeIds(byAgentId);
    return active.length === 1 ? active[0] : null;
  }
  if (digits(key).length < 7) return null;
  const tenantCountry = country ?? await getTenantPhoneCountry(tenantId);
  const e164 = e164Of(key, tenantCountry);
  if (!e164) return null;
  const byPhone = [...new Set(mappings.filter((row) => row.phoneNumber && e164Of(row.phoneNumber, tenantCountry) === e164).map((row) => row.userId))];
  if (byPhone.length) {
    const active = await activeIds(byPhone);
    if (active.length === 1) return active[0];
    if (active.length > 1) return null;
  }
  // Profile phones: candidates by digits (E.164 digits, national digits), then confirmed in E.164.
  const candidates = [...new Set([digits(e164), nationalDigits(e164, tenantCountry), digits(key)].filter((value) => value.length >= 7))];
  const users = await query<{ id: string; phone: string | null }>(
    `select id, phone from "User" where "tenantId" = $1 and status = 'ACTIVE' and "deletedAt" is null
        and regexp_replace(coalesce(phone, ''), '\\D', '', 'g') = any($2::text[])`,
    [tenantId, candidates],
  );
  const matched = users.filter((user) => e164Of(user.phone, tenantCountry) === e164);
  return matched.length === 1 ? matched[0].id : null;
}

export type CallerLeadOwner =
  | { found: true; ownerId: string; leadId: string; ownerActive: boolean; ownerName: string | null; ownerPhone: string | null }
  | { found: false; reason: "LEAD_NOT_FOUND" | "NO_OWNER" | "MULTIPLE_OWNERS" };

// The owner every live lead with this number shares (the inbound routing rule, owner decision
// 2026-12-13): leads without an owner are ignored when another lead has one; different owners is no
// answer. Shared by the routing lookup and the attribution of calls the dialler names no agent for.
export async function callerLeadOwner(tenantId: string, callerE164: string): Promise<CallerLeadOwner> {
  const rows = await query<{ leadId: string; ownerId: string | null; ownerActive: boolean | null; ownerName: string | null; ownerPhone: string | null }>(
    `select l.id::text as "leadId", l."ownerId"::text as "ownerId",
            (u.status = 'ACTIVE' and u."deletedAt" is null) as "ownerActive", u.name as "ownerName", u.phone as "ownerPhone"
       from "Lead" l
       left join "User" u on u.id::text = l."ownerId"::text and u."tenantId"::text = l."tenantId"::text
      where l."tenantId" = $1 and ${liveLead("l")} and regexp_replace(coalesce(l.phone, ''), '\\D', '', 'g') = $2
      order by l."updatedAt" desc
      limit 20`,
    [tenantId, digits(callerE164)],
  );
  if (!rows.length) return { found: false, reason: "LEAD_NOT_FOUND" };
  const owned = rows.filter((row) => row.ownerId);
  if (!owned.length) return { found: false, reason: "NO_OWNER" };
  if (new Set(owned.map((row) => row.ownerId)).size > 1) return { found: false, reason: "MULTIPLE_OWNERS" };
  const lead = owned[0];
  return { found: true, ownerId: String(lead.ownerId), leadId: lead.leadId, ownerActive: !!lead.ownerActive, ownerName: lead.ownerName, ownerPhone: lead.ownerPhone };
}

// Who an inbound call the dialler named no agent for is attributed to (owner decision 22 Dec 2026):
// the caller's lead owner by the routing rule (the person the CRM told the dialler to ring), active;
// else, with no caller number, the given lead's active owner; else nobody.
export async function leadOwnerForInboundCall(tenantId: string, input: { fromNumber?: string | null; leadId?: string | null }): Promise<string | null> {
  if (input.fromNumber) {
    const owner = await callerLeadOwner(tenantId, input.fromNumber);
    return owner.found && owner.ownerActive ? owner.ownerId : null;
  }
  if (!input.leadId) return null;
  const row = await queryOne<{ ownerId: string | null }>(
    `select l."ownerId"::text as "ownerId" from "Lead" l join "User" u on u.id::text = l."ownerId"::text and u."tenantId" = l."tenantId"
      where l."tenantId" = $1 and l.id::text = $2 and l."deletedAt" is null and u.status = 'ACTIVE' and u."deletedAt" is null`,
    [tenantId, input.leadId],
  );
  return row?.ownerId ?? null;
}
