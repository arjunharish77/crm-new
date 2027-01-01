import { LEAD_CAPTURE_FIELDS } from "@/lib/capture/rules";
import { leftOutLines } from "@/lib/capture/left-out";
import { cleanLine } from "@/lib/clean-text";
import { queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { tidySentLead, type LeftOut } from "@/lib/record-input";
import { updateLeadForTenant } from "@/lib/repositories/leads-postgres";
import { recordCapture, type CaptureActor, type CaptureWay } from "@/lib/server/capture/capture";
import { fieldPermissionMap } from "@/lib/server/field-permissions";

/**
 * A change that another system makes to one lead it names (a connected app, a voice bot), with nobody there to correct
 * it: a wrong email is left out, a text that is too long is shortened, the rest is saved, and the lead's timeline keeps
 * what was sent (owner, 1 Jan 2027). `current`: the lead as this sender may see it. An app that sends whole records back
 * sends old values again and again: what the lead has already is no news, nor is what its timeline says already.
 */
export async function updateLeadAsSent(actor: CaptureActor, way: CaptureWay, leadId: string, current: Record<string, unknown>, sent: Record<string, unknown>) {
  const { values, left: wrong } = tidySentLead(sent), access = fieldPermissionMap(actor as never, "leads"), payload = { ...sent }, left: LeftOut[] = [];
  for (const item of wrong) {
    const { field } = item, had = cleanLine(String(current[field] ?? "")), shortened = values[field];
    if (shortened) payload[field] = shortened; else delete payload[field];
    if (had === item.sent) delete payload[field];
    else if (had !== shortened && (access[field] ?? "editable") === "editable") left.push(item);
  }
  const lead = await updateLeadForTenant(actor as never, leadId, payload) as Record<string, unknown> | null;
  if (lead && left.length) {
    const result = Object.keys(payload).some((key) => JSON.stringify(lead[key] ?? null) !== JSON.stringify(current[key] ?? null)) ? "UPDATED" : "UNCHANGED";
    const fields = left.map(({ field, sent }) => ({ key: field, label: LEAD_CAPTURE_FIELDS.find((item) => item.key === field)!.label, value: values[field] ?? sent.slice(0, 500), outcome: values[field] ? ("CHANGED" as const) : ("INVALID" as const) }));
    await withTransaction({ id: actor.id, tenantId: actor.tenantId }, async (tx) => {
      const lines = leftOutLines(left).join("\n");
      if (await queryOne(`select id from "Activity" where "tenantId" = $1 and "leadId" = $2 and position($3 in notes) > 0 limit 1`, [actor.tenantId, leadId, lines], tx)) return;
      await recordCapture(tx, { actor, tenantId: actor.tenantId, origin: { way }, lead: { result, leadId, fields, matchedBy: null, left } });
    });
  }
  return { lead, left };
}
