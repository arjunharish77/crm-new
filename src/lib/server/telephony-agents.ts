import { queryOne } from "@/lib/db/query";
import { normalizeUserAgentMappings } from "@/lib/telephony-config";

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

// The CRM user a provider's agent id or number points to: a mapping's agent id, else a mapping's
// phone, else a user's profile phone.
export async function userIdForAgentKey(tenantId: string, config: Record<string, unknown>, agentKey: string): Promise<string | null> {
  const key = agentKey.trim();
  if (!key) return null;
  const mappings = normalizeUserAgentMappings(config?.userAgentMappings);
  const byAgentId = mappings.find((row) => row.agentId && row.agentId === key);
  if (byAgentId) return byAgentId.userId;
  const keyDigits = digits(key);
  if (keyDigits.length >= 7) {
    const byPhone = mappings.find((row) => row.phoneNumber && digits(row.phoneNumber) === keyDigits);
    if (byPhone) return byPhone.userId;
    const user = await queryOne<{ id: string }>(
      `select id from "User" where "tenantId" = $1 and regexp_replace(coalesce(phone, ''), '\\D', '', 'g') = $2 order by "createdAt" asc limit 1`,
      [tenantId, keyDigits],
    );
    return user?.id ?? null;
  }
  return null;
}
