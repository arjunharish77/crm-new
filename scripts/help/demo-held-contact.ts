import { randomUUID } from "crypto";
import { sql } from "../demo/db";
import { HELP_WORKSPACE } from "./demo-names";

// Messages and calls that wait above the day's limit for entries without a code, for the help picture. Written straight
// into the tables: nothing is sent or called, and no worker runs on this database.
const tenantId = HELP_WORKSPACE.id;

export async function addHeldContact() {
    await sql(`delete from "AutomationQueue" where "tenantId" = $1 and status = 'HELD'`, [tenantId]);
    await sql(`delete from "HeldContact" where "tenantId" = $1`, [tenantId]);
    const [form] = await sql<{ id: string }>(`select id from "Form" where "tenantId" = $1 order by (name = 'Website enquiry') desc, name limit 1`, [tenantId]);
    const [journey] = await sql<{ id: string; nodeId: string }>(
        `select a.id, n ->> 'id' as "nodeId" from "AutomationV2" a, jsonb_array_elements(a.workflow -> 'nodes') n where a."tenantId" = $1 and a."deletedAt" is null and a.name like '[Journey]%' and n -> 'data' ->> 'type' = 'send_email' order by n ->> 'id' limit 1`, [tenantId]);
    const leads = await sql<{ id: string; name: string; email: string; phone: string }>(
        `select id, name, email, phone from "Lead" where "tenantId" = $1 and "deletedAt" is null and email is not null and phone is not null and length(name) < 40 order by "createdAt" desc limit 7`, [tenantId]);
    if (!form || !journey) throw new Error("The demo workspace has no form or journey");
    for (const [n, lead] of leads.entries()) {
        // Two kinds of calls and messages, as they come in on a busy afternoon.
        const isCall = n === 1 || n === 4, queueId = isCall ? null : randomUUID(), minutes = 12 + n * 47;
        if (queueId) await sql(
            `insert into "AutomationQueue" (id, "tenantId", "automationId", "entityType", "entityId", record, "resumeNodeIds", "waitingNodeId", "runAt", status) values ($1, $2, $3, 'LEAD', $4, $5::jsonb, '[]'::jsonb, $6, now(), 'HELD')`,
            [queueId, tenantId, journey.id, lead.id, JSON.stringify({ id: lead.id, name: lead.name, email: lead.email, phone: lead.phone }), journey.nodeId]);
        const payload = isCall ? { start: "NEW" } : { queueId, automationId: journey.id, nodeId: journey.nodeId, step: "send_email", waits: null, recordType: "LEAD", recordId: lead.id };
        await sql(
            `insert into "HeldContact" (id, "tenantId", kind, what, "queueId", source, "sourceId", "leadId", payload, "createdAt", "expiresAt")
             values ($1, $2, $3, $4, $5, 'FORM', $6, $7, $8::jsonb, now() - make_interval(mins => $9), now() + interval '72 hours' - make_interval(mins => $9))`,
            [randomUUID(), tenantId, isCall ? "CALL" : "MESSAGE", isCall ? "FIRST_CALL" : "STEP", queueId, form.id, lead.id, JSON.stringify(payload), minutes]);
    }
}
