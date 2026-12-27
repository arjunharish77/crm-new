import { getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import { DEFAULT_PHONE_COUNTRY, phoneKey, type CountryCode } from "@/lib/phone";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { canReadRecordModule } from "@/lib/server/template-access";
import { requireTenantId } from "@/lib/server/tenant-guard";

// Who a one-off message about a record may go to: the record's own email/phone (an
// opportunity's are the student's), read through the same scoped, field-masked readers the record page
// uses, so a user who can't open the record (or can't see the field) can't message it.
export type RecordContactAddresses = { emails: string[]; phones: string[]; phoneCountry?: CountryCode };

type ContactUser = { id: string; tenantId: string | null } & Record<string, unknown>;

function collect(rows: Array<{ email?: unknown; phone?: unknown } | null | undefined>): RecordContactAddresses {
  const emails = new Set<string>();
  const phones = new Set<string>();
  for (const row of rows) {
    const email = typeof row?.email === "string" ? row.email.trim().toLowerCase() : "";
    const phone = typeof row?.phone === "string" ? row.phone.trim() : "";
    if (email.includes("@")) emails.add(email);
    if (phone) phones.add(phone);
  }
  return { emails: [...emails], phones: [...phones] };
}

export async function getRecordContactAddresses(user: ContactUser, entityType: string, entityId: string): Promise<RecordContactAddresses> {
  const tenantId = requireTenantId(user);
  const type = String(entityType ?? "").toUpperCase();
  // The readers below follow the person's record scope and hidden fields, not whether their role has the
  // module at all: somebody without Leads could read a lead's address with its id (27 Dec 2026).
  if ((type === "LEAD" || type === "OPPORTUNITY") && !canReadRecordModule(user as any, type)) throw new Error("RECORD_NOT_FOUND");
  let contacts: RecordContactAddresses;
  if (type === "LEAD") {
    const lead = await getLeadForTenant(user as any, entityId);
    if (!lead) throw new Error("RECORD_NOT_FOUND");
    contacts = collect([lead as any]);
  } else if (type === "OPPORTUNITY") {
    const opportunity = await getOpportunityForTenant(user as any, entityId);
    if (!opportunity) throw new Error("RECORD_NOT_FOUND");
    // An opportunity has its own phone and email (owner decision, 27 Dec 2026): whoever can open it may write
    // to them, also without access to the lead. A field the permission template hides comes back empty.
    contacts = collect([opportunity as any]);
  } else {
    throw new Error("RECORD_TYPE_NOT_SENDABLE");
  }
  return contacts.phones.length ? { ...contacts, phoneCountry: await getTenantPhoneCountry(tenantId) } : contacts;
}

export function recipientMatchesRecord(channel: "EMAIL" | "WHATSAPP" | "SMS", recipient: string, contacts: RecordContactAddresses): boolean {
  if (channel === "EMAIL") return contacts.emails.includes(String(recipient ?? "").trim().toLowerCase());
  const country = contacts.phoneCountry ?? DEFAULT_PHONE_COUNTRY;
  const wanted = phoneKey(recipient, country);
  // Compare complete, valid E.164 identities. A matching suffix must never authorize a
  // different country, and invalid/short strings must not authorize any recipient.
  return !!wanted && contacts.phones.some((phone) => phoneKey(phone, country) === wanted);
}
