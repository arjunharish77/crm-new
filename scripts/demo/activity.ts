import { createActivityForTenant, createNoteForTenant, createTelephonyCallLogForTenant } from "../../src/lib/server/crm";
import { createTaskForTenant, updateTaskForTenant } from "../../src/lib/server/tasks";
import { logCallDispositionForTenant } from "../../src/lib/server/dispositions";
import { int, pick, type LeadSpec, type Rng } from "./data";
import { istAt, sql } from "./db";
import type { SeededLead } from "./leads";
import type { SeededOpportunity } from "./opportunities";
import type { DemoPeople } from "./people";
import type { DemoSetup } from "./setup";

export type TouchKind = "call" | "counselling" | "whatsapp" | "campusVisit" | "parentMeeting" | "note";
export type CallStatus = "completed" | "no-answer" | "busy" | "missed";
export type TouchSpec = { leadIndex: number; kind: TouchKind; daysAgo: number; hour: number; minute: number; callStatus?: CallStatus; direction?: "OUTBOUND" | "INBOUND"; durationSec?: number; disposition?: "interested" | "wantsVisit" | "callBack" | "notInterested" | "noAnswer" | "busy" | null; text: string };
export type TaskSpec = { leadIndex: number; title: string; priority: "LOW" | "MEDIUM" | "HIGH" | "URGENT"; dueDaysFromNow: number; completed: boolean };

const STATUS_WEIGHT: Record<string, number> = { NEW: 1, CONTACTED: 2, COUNSELLING_SCHEDULED: 3, COUNSELLED: 4, QUALIFIED: 4, APPLICATION_STARTED: 5, CONVERTED: 6, LOST: 2 };
const KIND_WEIGHTS: Array<[TouchKind, number]> = [["call", 55], ["whatsapp", 12], ["counselling", 12], ["note", 10], ["campusVisit", 6], ["parentMeeting", 5]];
const draw = <T,>(rng: Rng, items: Array<[T, number]>): T => { let roll = rng() * items.reduce((sum, [, weight]) => sum + weight, 0); for (const [item, weight] of items) if ((roll -= weight) < 0) return item; return items[0][0]; };

const TEXT: Record<Exclude<TouchKind, "call" | "note">, (lead: Pick<LeadSpec, "name" | "course">) => string> = {
    counselling: (lead) => `Counselling session with ${lead.name.split(" ")[0]} on ${lead.course}: discussed eligibility, fees and placements. Parents to join next session.`,
    whatsapp: (lead) => `Shared ${lead.course} brochure and fee structure on WhatsApp. Asked about hostel availability.`,
    campusVisit: () => "Campus visit with parents: toured labs, library and hostel. Liked the placement record.",
    parentMeeting: () => "Met father; concerned about total cost. Explained instalment plan and merit scholarship.",
};
const CALL_TEXT: Record<CallStatus, string> = { completed: "Discussed course details and next steps.", "no-answer": "No answer; will try again.", busy: "Line busy.", missed: "Missed call from the student." };

export function planTouches(leads: Array<Pick<LeadSpec, "statusKey" | "createdDaysAgo" | "name" | "course">>, total: number, rng: Rng): TouchSpec[] {
    const weights = leads.map((lead) => STATUS_WEIGHT[lead.statusKey] ?? 1);
    const sum = weights.reduce((a, b) => a + b, 0);
    const shares = weights.map((weight) => Math.floor((weight / sum) * total));
    for (let index = 0, left = total - shares.reduce((a, b) => a + b, 0); left > 0; index = (index + 1) % leads.length, left--) shares[index]++;
    const touches: TouchSpec[] = [];
    leads.forEach((lead, leadIndex) => {
        for (let n = 0; n < shares[leadIndex]; n++) {
            const kind = draw(rng, KIND_WEIGHTS);
            const daysAgo = int(rng, 0, lead.createdDaysAgo);
            const base = { leadIndex, kind, daysAgo, hour: int(rng, 9, 19), minute: int(rng, 0, 59) };
            if (kind === "note") { touches.push({ ...base, text: pick(rng, [`Prefers a call after 6 pm. Interested in ${lead.course} with scholarship.`, "Has offers from two other colleges; decision expected after results.", "Education loan being arranged through SBI; needs provisional admission letter."]) }); continue; }
            if (kind !== "call") { touches.push({ ...base, text: TEXT[kind](lead) }); continue; }
            const callStatus = draw<CallStatus>(rng, [["completed", 55], ["no-answer", 25], ["busy", 10], ["missed", 10]]);
            const disposition = callStatus === "no-answer" ? "noAnswer" : callStatus === "busy" ? "busy" : callStatus === "missed" ? null
                : lead.statusKey === "LOST" ? "notInterested" : draw(rng, [["interested", 5], ["wantsVisit", 2], ["callBack", 3]] as Array<[TouchSpec["disposition"], number]>);
            touches.push({ ...base, callStatus, direction: callStatus === "missed" ? "INBOUND" : rng() < 0.85 ? "OUTBOUND" : "INBOUND", durationSec: callStatus === "completed" ? int(rng, 60, 900) : 0, disposition, text: CALL_TEXT[callStatus] });
        }
    });
    return touches;
}

export function planTasks(leads: Array<Pick<LeadSpec, "statusKey" | "name" | "course">>, rng: Rng): TaskSpec[] {
    const tasks: TaskSpec[] = [];
    leads.forEach((lead, leadIndex) => {
        const closed = lead.statusKey === "CONVERTED" || lead.statusKey === "LOST";
        if (rng() > (closed ? 0.25 : 0.55)) return;
        const first = lead.name.split(" ")[0];
        const title = pick(rng, [`Call ${first} about ${lead.course} fees`, `Send scholarship form to ${first}`, `Follow up on documents with ${first}`, `Book campus visit for ${first}'s family`, `Confirm counselling slot with ${first}`]);
        const completed = closed || rng() < 0.3;
        tasks.push({ leadIndex, title, priority: pick(rng, ["LOW", "MEDIUM", "MEDIUM", "HIGH", "URGENT"] as const), dueDaysFromNow: completed ? -int(rng, 1, 40) : rng() < 0.35 ? -int(rng, 1, 10) : int(rng, 0, 14), completed });
    });
    return tasks;
}

// Moves a record's audit rows to the date the work happened, so the lead history agrees with the timeline.
async function dateAudit(tenantId: string, entityId: string, createdAt: string, action?: string) {
    await sql(`update "AuditLog" set "createdAt" = $1 where "tenantId" = $2 and "entityId"::text = $3${action ? ` and action = '${action}'` : ""}`, [createdAt, tenantId, entityId]);
}

export async function seedActivity(people: DemoPeople, setup: DemoSetup, leads: SeededLead[], opportunities: SeededOpportunity[], total: number, rng: Rng) {
    const tenantId = people.admin.actor.tenantId;
    const actorFor = (lead: SeededLead) => (lead.ownerKey === "partner" ? people.head.actor : people[lead.ownerKey].actor);
    const opportunityOf = new Map(opportunities.map((opportunity) => [opportunity.leadId, opportunity]));
    const counts = { calls: 0, activities: 0, notes: 0, tasks: 0, dispositions: 0 };
    const officeNumber = "+919845000123";
    const nowMs = Date.now();
    // Never earlier than the student's enquiry and never in the future.
    const clampAt = (iso: string, lead: SeededLead) => new Date(Math.min(nowMs - 3_600_000, Math.max(new Date(iso).getTime(), new Date(lead.createdAt).getTime() + 1_800_000))).toISOString();

    for (const [index, touch] of planTouches(leads, total, rng).entries()) {
        const lead = leads[touch.leadIndex];
        const actor = actorFor(lead);
        const opportunity = opportunityOf.get(lead.id);
        const opportunityId = opportunity && rng() < 0.5 ? opportunity.id : null;
        const at = clampAt(istAt(touch.daysAgo, touch.hour, touch.minute), lead);
        if (touch.kind === "call") {
            const ended = new Date(new Date(at).getTime() + ((touch.durationSec ?? 0) + 20) * 1000).toISOString();
            const outbound = touch.direction === "OUTBOUND";
            const log: any = await createTelephonyCallLogForTenant(actor, {
                provider: "manual", callId: `demo-${tenantId.slice(0, 8)}-${index}`, direction: touch.direction,
                fromNumber: outbound ? officeNumber : lead.phone, toNumber: outbound ? lead.phone : officeNumber,
                status: touch.callStatus, duration: touch.durationSec || null, startedAt: at, endedAt: ended,
                leadId: lead.id, opportunityId, agentId: actor.id, metadata: { source: "demo" },
            });
            await sql(`update "TelephonyCallLog" set "createdAt" = $1 where id::text = $2 and "tenantId" = $3`, [at, log.id, tenantId]);
            await dateAudit(tenantId, log.id, at);
            if (log.activityId) {
                await sql(`update "Activity" set "createdAt" = $1, "completedAt" = $2, "updatedAt" = $2, notes = coalesce(notes, '') || $3 where id::text = $4 and "tenantId" = $5`, [at, ended, `\n${touch.text}`, log.activityId, tenantId]);
                await dateAudit(tenantId, log.activityId, at);
            }
            counts.calls++;
            if (touch.disposition) {
                const callbackAt = touch.disposition === "callBack" ? istAt(touch.daysAgo - 2, 18, 0) : null;
                const disposition: any = await logCallDispositionForTenant(actor, {
                    callLogId: log.id, leadId: lead.id, opportunityId, dispositionOutcomeId: setup.outcomes[touch.disposition],
                    interestLevel: touch.disposition === "interested" || touch.disposition === "wantsVisit" ? pick(rng, ["HOT", "WARM"] as const) : touch.disposition === "notInterested" ? "COLD" : null,
                    reasonLost: touch.disposition === "notInterested" ? pick(rng, ["Chose another university", "Fees too high", "Moving abroad for studies"] as const) : null,
                    nextAction: touch.disposition === "callBack" ? "Discuss scholarship and fee instalments" : null,
                    callbackAt, notes: touch.text,
                });
                await sql(`update "CallDisposition" set "createdAt" = $1 where id::text = $2 and "tenantId" = $3`, [ended, disposition.id, tenantId]);
                await dateAudit(tenantId, disposition.id, ended);
                if (disposition.taskId) {
                    // A callback that fell due more than a week ago was made; recent ones stay open (some overdue).
                    const done = touch.daysAgo - 2 > 7;
                    if (done) await updateTaskForTenant(actor, disposition.taskId, { status: "COMPLETED", completionNote: "Called back" });
                    await sql(`update "Task" set "createdAt" = $1, "updatedAt" = $1, "completedAt" = case when status = 'COMPLETED' then $2::timestamptz else "completedAt" end where id::text = $3 and "tenantId" = $4`, [ended, callbackAt, disposition.taskId, tenantId]);
                    await dateAudit(tenantId, disposition.taskId, ended, "CREATE");
                    await dateAudit(tenantId, disposition.taskId, callbackAt!, "UPDATE");
                }
                counts.dispositions++;
            }
        } else if (touch.kind === "note") {
            const note: any = await createNoteForTenant(actor, "LEAD", lead.id, touch.text);
            await sql(`update "Note" set "createdAt" = $1, "updatedAt" = $1 where id::text = $2 and "tenantId" = $3`, [at, note.id, tenantId]);
            await dateAudit(tenantId, note.id, at);
            counts.notes++;
        } else {
            const typeId = setup.activityTypes[touch.kind];
            const activity: any = await createActivityForTenant(actor, { typeId, leadId: lead.id, opportunityId, outcome: touch.kind === "whatsapp" ? "FOLLOW_UP_NEEDED" : "SUCCESS", notes: touch.text });
            await sql(`update "Activity" set "createdAt" = $1, "completedAt" = $1, "updatedAt" = $1 where id::text = $2 and "tenantId" = $3`, [at, activity.id, tenantId]);
            await dateAudit(tenantId, activity.id, at);
            counts.activities++;
        }
    }

    for (const task of planTasks(leads, rng)) {
        const lead = leads[task.leadIndex];
        const actor = actorFor(lead);
        const due = istAt(-task.dueDaysFromNow, 17, 0);
        const created: any = await createTaskForTenant(actor, { title: task.title, priority: task.priority, leadId: lead.id, opportunityId: opportunityOf.get(lead.id)?.id ?? null, dueAt: due, reminderAt: null });
        if (task.completed) await updateTaskForTenant(actor, created.id, { status: "COMPLETED", completionNote: "Done" });
        const createdAt = clampAt(istAt(Math.max(0, -task.dueDaysFromNow) + int(rng, 1, 5), 11, 0), lead);
        const completedAt = clampAt(istAt(Math.max(0, -task.dueDaysFromNow), 16, 30), lead);
        await sql(`update "Task" set "createdAt" = $1, "updatedAt" = $1, "completedAt" = case when status = 'COMPLETED' then $2::timestamptz else "completedAt" end where id::text = $3 and "tenantId" = $4`, [createdAt, completedAt, created.id, tenantId]);
        await dateAudit(tenantId, created.id, createdAt, "CREATE");
        await dateAudit(tenantId, created.id, completedAt, "UPDATE");
        counts.tasks++;
    }
    // No reminders for the worker to fire on demo data (the callback tasks carry one).
    await sql(`update "Task" set "reminderAt" = null where "tenantId" = $1 and "reminderAt" is not null`, [tenantId]);
    return counts;
}
