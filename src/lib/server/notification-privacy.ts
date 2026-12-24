import { query } from "@/lib/db/query";
import type { FieldPermissionUser } from "@/lib/field-permission-map";
import { hiddenContactFields, hideContactsInText, hideContactsInValue, HIDDEN_NAME } from "@/lib/server/record-privacy";

// A notification keeps the words it was written with, so what its reader may not see is taken out as it
// is read: in the bell, on the notifications page and in the live stream (owner decision, 23 Dec 2026).

type Shown = { title: string; message: string; data?: any };

function leadIdOf(data: any): string | null {
  if (!data || typeof data !== "object") return null;
  const id = data.leadId ?? (String(data.entityType ?? "").toUpperCase() === "LEAD" ? data.entityId : null);
  return typeof id === "string" && id ? id : null;
}

export async function maskNotificationsForUser<T extends Shown>(user: FieldPermissionUser & { tenantId: string | null }, rows: T[]): Promise<T[]> {
  const hidden = hiddenContactFields(user);
  if (!rows.length || !user.tenantId || (!hidden.phone && !hidden.email && !hidden.name)) return rows;
  const ids = hidden.name ? [...new Set(rows.map((row) => leadIdOf(row.data)).filter((id): id is string => !!id))] : [];
  const leads = ids.length ? await query<{ id: string; name: string | null }>(`select id, name from "Lead" where "tenantId" = $1 and id = any($2::text[])`, [user.tenantId, ids]) : [];
  const names = new Map(leads.map((lead) => [lead.id, lead.name?.trim() ?? ""]));
  return rows.map((row) => {
    const name = names.get(leadIdOf(row.data) ?? "");
    const text = (value: string) => hideContactsInText(user, name ? value.replaceAll(name, HIDDEN_NAME) : value);
    const data = row.data && typeof row.data === "object" ? { ...hideContactsInValue(user, row.data) } : row.data;
    if (hidden.name && data && typeof data === "object") for (const key of ["leadName", "recordName", "name"]) if (typeof data[key] === "string") delete data[key];
    return { ...row, title: text(row.title), message: text(row.message), data };
  });
}
