import { query, queryOne, type Queryable } from "@/lib/db/query";
import { formatPhone, type CountryCode, type PhoneFormat } from "@/lib/phone";
import { PHONE_TOKEN_VARIANTS } from "@/lib/phone-token-names";
import { getTenantPhoneSettings } from "@/lib/server/phone";

export function phoneTokenSet(base: string, value: unknown, options: { country: CountryCode; defaultFormat: PhoneFormat }) {
  const tokens: Record<string, string> = { [base]: "" };
  for (const variant of Object.keys(PHONE_TOKEN_VARIANTS)) tokens[`${base}.${variant}`] = "";
  if (value === null || value === undefined || value === "") return tokens;
  try {
    const built: Record<string, string> = { [base]: formatPhone(value, options.defaultFormat, options.country) };
    for (const [variant, format] of Object.entries(PHONE_TOKEN_VARIANTS)) built[`${base}.${variant}`] = formatPhone(value, format, options.country);
    Object.assign(tokens, built);
  } catch {
    tokens[base] = String(value); // historic invalid value: data, not a dialling target
  }
  return tokens;
}

async function customPhoneKeys(tenantId: string, client?: Queryable) {
  return query<{ key: string; object: "lead" | "opportunity" }>(
    `select fd.key, od.name as object from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
      where fd."tenantId" = $1 and fd."isCustom" = true and fd."deletedAt" is null and upper(fd.type) = 'PHONE' and od.name in ('lead', 'opportunity')`,
    [tenantId], client,
  );
}

export async function recordPhoneTokens(
  tenantId: string,
  input: { lead?: Record<string, any> | null; opportunity?: Record<string, any> | null; ownerId?: string | null; ownerPhone?: string | null; agentPhone?: string | null; recipient?: string | null },
  options: { defaultFormat?: PhoneFormat; agentFormat?: PhoneFormat; client?: Queryable } = {},
) {
  const settings = await getTenantPhoneSettings(tenantId, options.client);
  const base = { country: settings.defaultPhoneCountry, defaultFormat: options.defaultFormat ?? settings.phoneDisplayFormat };
  const tokens: Record<string, string> = {};
  if (input.lead) Object.assign(tokens, phoneTokenSet("lead.phone", input.lead.phone, base));
  for (const field of input.lead || input.opportunity ? await customPhoneKeys(tenantId, options.client) : []) {
    const record = field.object === "lead" ? input.lead : input.opportunity;
    if (record) Object.assign(tokens, phoneTokenSet(`${field.object}.${field.key}`, record.customFields?.[field.key], base));
  }
  let ownerPhone = input.ownerPhone;
  const ownerId = input.ownerId ?? input.lead?.ownerId ?? input.opportunity?.ownerId;
  if (ownerPhone === undefined && ownerId) {
    ownerPhone = (await queryOne<{ phone: string | null }>('select phone from "User" where "tenantId" = $1 and id = $2', [tenantId, ownerId], options.client))?.phone ?? null;
  }
  if (ownerPhone !== undefined) Object.assign(tokens, phoneTokenSet("owner.phone", ownerPhone, base));
  if (input.agentPhone !== undefined) Object.assign(tokens, phoneTokenSet("agent.phone", input.agentPhone, { ...base, defaultFormat: options.agentFormat ?? base.defaultFormat }));
  if (input.recipient !== undefined) Object.assign(tokens, phoneTokenSet("recipient", input.recipient, base));
  return tokens;
}
