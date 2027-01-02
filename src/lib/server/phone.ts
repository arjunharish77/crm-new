import { queryOne, type Queryable } from "@/lib/db/query";
import { workspaceSetup } from "@/lib/server/workspace-setup-cache";
import { isPhoneDisplayFormat, phoneColumns, phoneCountry, phoneForStorage, phoneInputText, PHONE_ERROR, PhoneValidationError, type PhoneAnswerCheck, type CountryCode, type PhoneColumns, type PhoneDisplayFormat } from "@/lib/phone";

export async function getPhoneInputCountry(tenantId: string | null, value: unknown, client?: Queryable): Promise<CountryCode> {
  // An explicit international prefix already resolves the country, so skip the DB lookup.
  if (/^(\+|00)/.test(phoneInputText(value))) return "IN";
  return getTenantPhoneCountry(tenantId, client);
}

// Kept for at most 30 seconds, for each workspace apart (workspace-setup-cache.ts). A transaction client reads the
// saved row: that keeps form/API compound writes atomic.
export async function getTenantPhoneCountry(tenantId: string | null, client?: Queryable): Promise<CountryCode> {
  if (!tenantId) return "IN";
  const read = async () => {
    const row = await queryOne<{ country: unknown }>(
      `select "featureFlags"->'generalSettings'->>'defaultPhoneCountry' as country from "TenantConfig" where "tenantId" = $1 limit 1`,
      [tenantId], client,
    );
    return row && phoneCountry(row.country);
  };
  return (await (client ? read() : workspaceSetup(tenantId, "phoneCountry", read))) ?? phoneCountry(undefined);
}

export async function tenantPhoneColumns(tenantId: string | null, value: unknown, client?: Queryable): Promise<PhoneColumns> {
  if (value === null || value === undefined || value === "") return { phone: null, phoneCountryCode: null, phoneNational: null };
  if (typeof value !== "string" || !/^\+?[\d\s().-]+$/.test(phoneInputText(value))) throw new PhoneValidationError();
  return phoneColumns(value, await getPhoneInputCountry(tenantId, value, client));
}

export async function tenantPhoneForStorage(tenantId: string | null, value: unknown, client?: Queryable) {
  return (await tenantPhoneColumns(tenantId, value, client)).phone;
}

export async function getTenantPhoneSettings(tenantId: string | null, client?: Queryable): Promise<{ defaultPhoneCountry: CountryCode; phoneDisplayFormat: PhoneDisplayFormat }> {
  if (!tenantId) return { defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" };
  const read = () => queryOne<{ country: unknown; displayFormat: unknown }>(
    `select "featureFlags"->'generalSettings'->>'defaultPhoneCountry' as country,
            "featureFlags"->'generalSettings'->>'phoneDisplayFormat' as "displayFormat"
       from "TenantConfig" where "tenantId" = $1 limit 1`,
    [tenantId], client,
  );
  const row = await (client ? read() : workspaceSetup(tenantId, "phoneSettings", read));
  return { defaultPhoneCountry: phoneCountry(row?.country), phoneDisplayFormat: isPhoneDisplayFormat(row?.displayFormat) ? row.displayFormat : "DASHED" };
}

// The server's check for a phone answer: E.164 or the phone message (the browser takes lenientPhoneCheck).
export const strictPhoneCheck: PhoneAnswerCheck = (value, country) => {
  try { return { value: phoneForStorage(value, country) ?? "" }; } catch { return { error: PHONE_ERROR }; }
};
