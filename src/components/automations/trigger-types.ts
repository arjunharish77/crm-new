import { PORTAL_TRIGGERS } from "@/lib/automation-portal-triggers";

// What starts an automation, shared by the builder and the Automations list. `scope` decides
// which record fields the builder offers for conditions and actions.
export const TRIGGER_TYPES = [
    { value: "LEAD_CREATED", label: "New lead", scope: "lead" },
    { value: "LEAD_UPDATED", label: "Lead update", scope: "lead" },
    { value: "LEAD_ADDED_TO_LIST", label: "Lead added to list", scope: "lead" },
    { value: "LEAD_DATE", label: "Lead specific date", scope: "lead" },
    { value: "LEAD_DISTRIBUTION_SUCCESS", label: "Lead auto-assigned", scope: "lead" },
    { value: "LEAD_DISTRIBUTION_FAILED", label: "Lead auto-assignment failed", scope: "lead" },
    { value: "OPPORTUNITY_CREATED", label: "New opportunity", scope: "opportunity" },
    { value: "OPPORTUNITY_UPDATED", label: "Opportunity update", scope: "opportunity" },
    { value: "STAGE_CHANGED", label: "Opportunity stage changed", scope: "opportunity" },
    { value: "OPPORTUNITY_DATE", label: "Opportunity specific date", scope: "opportunity" },
    { value: "OPPORTUNITY_DISTRIBUTION_SUCCESS", label: "Opportunity auto-assigned", scope: "opportunity" },
    { value: "OPPORTUNITY_DISTRIBUTION_FAILED", label: "Opportunity auto-assignment failed", scope: "opportunity" },
    { value: "ACTIVITY_CREATED", label: "New activity on lead", scope: "activity_lead" },
    { value: "ACTIVITY_UPDATED", label: "Activity update on lead", scope: "activity_lead" },
    { value: "ACTIVITY_CREATED_ON_OPPORTUNITY", label: "New activity on opportunity", scope: "activity_opportunity" },
    { value: "ACTIVITY_UPDATED_ON_OPPORTUNITY", label: "Activity update on opportunity", scope: "activity_opportunity" },
    { value: "ACTIVITY_CREATED_ON_ACTIVITY", label: "New activity on activity", scope: "activity_activity" },
    { value: "TASK_CREATED_ON_LEAD", label: "Task created on lead", scope: "task_lead" },
    { value: "TASK_UPDATED_ON_LEAD", label: "Task updated on lead", scope: "task_lead" },
    { value: "TASK_COMPLETED_ON_LEAD", label: "Task completed on lead", scope: "task_lead" },
    { value: "TASK_REMINDER_ON_LEAD", label: "Task reminder on lead", scope: "task_lead" },
    { value: "TASK_OVERDUE_ON_LEAD", label: "Task overdue on lead", scope: "task_lead" },
    { value: "TASK_CREATED_ON_OPPORTUNITY", label: "Task created on opportunity", scope: "task_opportunity" },
    { value: "TASK_UPDATED_ON_OPPORTUNITY", label: "Task updated on opportunity", scope: "task_opportunity" },
    { value: "TASK_COMPLETED_ON_OPPORTUNITY", label: "Task completed on opportunity", scope: "task_opportunity" },
    { value: "TASK_REMINDER_ON_OPPORTUNITY", label: "Task reminder on opportunity", scope: "task_opportunity" },
    { value: "TASK_OVERDUE_ON_OPPORTUNITY", label: "Task overdue on opportunity", scope: "task_opportunity" },
    // Fired by recordTelephonyCallEvent (src/lib/server/telephony-webhook.ts) against whichever
    // Lead or Opportunity the call is linked to -- like REGULAR_INTERVAL/MANUAL above, these
    // aren't strictly Lead-scoped, so "lead" is used here as the same established catch-all
    // scope for a trigger that can't commit to one entity type ahead of time.
    { value: "CALL_MISSED", label: "Call missed", scope: "lead" },
    { value: "CALL_ANSWERED", label: "Call answered", scope: "lead" },
    { value: "CALL_COMPLETED", label: "Call completed", scope: "lead" },
    { value: "CALL_FAILED", label: "Call failed", scope: "lead" },
    { value: "RECORDING_AVAILABLE", label: "Call recording available", scope: "lead" },
    { value: "DISPOSITION_SELECTED", label: "Call disposition selected", scope: "lead" },
    { value: "COMMUNICATION_SENT", label: "Communication sent", scope: "communication" },
    { value: "COMMUNICATION_DELIVERED", label: "Communication delivered", scope: "communication" },
    { value: "COMMUNICATION_OPENED", label: "Email opened", scope: "communication" },
    { value: "COMMUNICATION_CLICKED", label: "Link clicked", scope: "communication" },
    { value: "COMMUNICATION_REPLIED", label: "Reply received", scope: "communication" },
    { value: "COMMUNICATION_BOUNCED", label: "Message bounced", scope: "communication" },
    { value: "COMMUNICATION_FAILED", label: "Message failed", scope: "communication" },
    { value: "COMMUNICATION_UNSUBSCRIBED", label: "Unsubscribed", scope: "communication" },
    // P3 WP-3N: email (Unnatify email / SES) engagement triggers are durable (automation-engagement.ts).
    { value: "COMMUNICATION_COMPLAINED", label: "Marked as spam", scope: "communication" },
    { value: "REGULAR_INTERVAL", label: "At regular intervals", scope: "lead" },
    { value: "MANUAL", label: "Manual trigger", scope: "lead" },
    { value: "CASE_CREATED", label: "New case", scope: "case" },
    { value: "CASE_UPDATED", label: "Case updated", scope: "case" },
    { value: "CASE_ASSIGNED", label: "Case assigned", scope: "case" },
    { value: "CASE_STATUS_CHANGED", label: "Case status changed", scope: "case" },
    { value: "CASE_RESOLVED", label: "Case resolved", scope: "case" },
    { value: "CASE_REOPENED", label: "Case reopened", scope: "case" },
    { value: "CASE_COMMENTED", label: "Case commented", scope: "case" },
    { value: "CASE_SLA_WARNING", label: "Case SLA warning", scope: "case" },
    { value: "CASE_SLA_BREACHED", label: "Case SLA breached", scope: "case" },
    { value: "CASE_SATISFACTION_SUBMITTED", label: "Case satisfaction submitted", scope: "case" },
    { value: "CASE_MERGED", label: "Case merged", scope: "case" },
    { value: "APPLICATION_CREATED", label: "New application", scope: "application" },
    { value: "APPLICATION_UPDATED", label: "Application changed", scope: "application" },
    { value: "APPLICATION_STAGE_CHANGED", label: "Application stage changed", scope: "application" },
    { value: "APPLICATION_DOCUMENT_UPLOADED", label: "Application document uploaded", scope: "application" },
    { value: "APPLICATION_DOCUMENT_REVIEWED", label: "Application document reviewed", scope: "application" },
    // What people do on a portal. The run is about the lead, and has the application or opportunity with it.
    ...PORTAL_TRIGGERS.map(({ value, label }) => ({ value: value as string, label: label as string, scope: "portal" })),
    // Gap checklist Module 16's app event bus, "triggers" half -- an installed app calling
    // POST /api/v1/apps/automation-events fires this, optionally narrowed to one specific app
    // and/or event name via the App/Event Name fields below (triggerMatches' APP_EVENT branch
    // in automations-postgres.ts); left blank, it fires for every app-originated event tenant-wide.
    { value: "APP_EVENT", label: "App event", scope: "app_event" },
];

/**
 * Triggers that no part of the CRM starts yet. They aren't offered any more and can't be published or switched on;
 * an automation saved with one still shows its name.
 */
export const TRIGGERS_NOTHING_STARTS: ReadonlySet<string> = new Set(["LEAD_DATE", "OPPORTUNITY_DATE", "REGULAR_INTERVAL", "ACTIVITY_CREATED_ON_ACTIVITY"]);

/**
 * Activity and task triggers on an opportunity. They never started for a chosen opportunity type until 28 Dec 2026,
 * so one that was switched on before may not begin to act by itself: it starts only after an admin publishes it
 * again. Publishing writes this key, with its time, into the live trigger; nothing else does (automations-postgres.ts).
 */
export const PUBLISHED_FOR_OPPORTUNITY = "publishedForOpportunity";
export const isOnOpportunityTrigger = (type: unknown) => /^(ACTIVITY|TASK)_[A-Z]+_ON_OPPORTUNITY$/.test(String(type ?? ""));

/** For a published automation: it looks right and never starts until it is published again. */
export const needsPublishingAgain = (liveTrigger: Record<string, any> | null | undefined) =>
    isOnOpportunityTrigger(liveTrigger?.type) && !!liveTrigger?.opportunityTypeId && !liveTrigger[PUBLISHED_FOR_OPPORTUNITY];

export const PUBLISH_AGAIN = "This automation doesn't start yet. Publish it again to make it work. Read its steps first, because messages may go out.";

export function triggerLabel(type: string | null | undefined) {
    if (!type) return "Manual trigger";
    return TRIGGER_TYPES.find((trigger) => trigger.value === type)?.label ?? type.replaceAll("_", " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());
}

/**
 * A step's name as people read it. The first step says when the automation starts ("New lead"): its saved name is
 * only "Trigger", or the code of the event ("LEAD_CREATED") in an automation made outside this editor.
 */
export function stepName(data: Record<string, any> | null | undefined, triggerType?: string | null): string {
    const label = String(data?.label ?? "").trim();
    const code = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/.test(label);
    if (data?.type === "trigger" && (!label || label === "Trigger" || code)) return triggerType ? triggerLabel(triggerType) : code ? triggerLabel(label) : "Trigger";
    return (code ? triggerLabel(label) : label) || String(data?.type ?? "step").replaceAll("_", " ");
}

const GROUP_BY_SCOPE: Record<string, string> = {
    lead: "Leads", opportunity: "Opportunities", activity_lead: "Activities", activity_opportunity: "Activities", activity_activity: "Activities", task_lead: "Tasks", task_opportunity: "Tasks",
    communication: "Messages", case: "Cases", application: "Applications", portal: "Portal", app_event: "Other",
};
const groupOf = (trigger: { value: string; scope: string }) =>
    /^(CALL_|RECORDING_|DISPOSITION_)/.test(trigger.value) ? "Calls" : ["REGULAR_INTERVAL", "MANUAL"].includes(trigger.value) ? "Other" : GROUP_BY_SCOPE[trigger.scope] ?? "Other";

/** The triggers under short headings, in their own order; "Other" comes last. */
export function triggerGroups<T extends { value: string; scope: string }>(triggers: readonly T[]): Array<{ title: string; triggers: T[] }> {
    const groups = new Map<string, T[]>();
    for (const trigger of triggers) groups.set(groupOf(trigger), [...(groups.get(groupOf(trigger)) ?? []), trigger]);
    return [...groups].map(([title, list]) => ({ title, triggers: list })).sort((a, b) => Number(a.title === "Other") - Number(b.title === "Other"));
}
