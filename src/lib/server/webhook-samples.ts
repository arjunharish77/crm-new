import type { PhoneFormat } from "@/lib/phone-formats";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { ACTIVITY_COLUMNS } from "@/lib/repositories/activities-postgres";
import { CASE_COLUMNS } from "@/lib/repositories/cases-postgres";
import { LEAD_COLUMNS } from "@/lib/repositories/leads-postgres";
import { OPPORTUNITY_COLUMNS } from "@/lib/repositories/opportunities-postgres";
import { TASK_COLUMNS } from "@/lib/repositories/tasks-postgres";
import { WEBHOOK_EVENT_TYPES, buildSubscriptionWebhookBody, subscriptionWebhookHeaders, type WebhookEventType } from "@/lib/server/webhook-outbox";

// Sample records: one invented record per domain with the same keys the producers send. Each
// key list comes from the column constant of the query that produces the record, so a column
// added there shows up here (the keys test fails until its example value is chosen).
function columnKeys(columns: string): string[] {
  return columns.split(",").map((part) => part.trim().replace(/^"|"$/g, "")).filter(Boolean);
}

function sampleRecord(columns: string, values: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...Object.fromEntries(columnKeys(columns).map((key) => [key, key in values ? values[key] : null])), ...extra };
}

const WHEN = "2026-01-15T10:30:00.000Z";
const TENANT = "ten_sample";
const LEAD_ID = "lead_sample_1";
const OPPORTUNITY_ID = "opp_sample_1";

const SAMPLE_LEAD = sampleRecord(
  LEAD_COLUMNS,
  { duplicateWarnings: [], phoneReviewReason: null, phoneCountryCode: "+91", phoneNational: "1234567890", id: LEAD_ID, name: "Demo Student 1", email: "demo.student1@example.com", phone: "+911234567890", company: "Example Traders", source: "Website", status: "New", score: 40, tags: ["priority"], createdBy: "user_sample_1", createdAt: WHEN, updatedAt: WHEN, ownerId: "user_sample_1", doNotEmail: false, doNotCall: false, doNotSms: false, doNotWhatsapp: false },
  { customFields: { city: "Pune" }, customFieldLabels: { city: "City" }, assignedUserId: "user_sample_1", predictiveScore: null, pendingNbaCount: 0 },
);

const SAMPLE_OPPORTUNITY = sampleRecord(
  OPPORTUNITY_COLUMNS,
  { duplicateWarnings: [], id: OPPORTUNITY_ID, tenantId: TENANT, objectId: "obj_sample_1", leadId: LEAD_ID, opportunityTypeId: "type_sample_1", stageId: "stage_sample_1", title: "Annual plan", amount: 120000, expectedCloseDate: "2026-02-28", priority: "MEDIUM", tags: [], ownerId: "user_sample_1", createdAt: WHEN, updatedAt: WHEN },
  { customFields: {}, customFieldLabels: {} },
);

const SAMPLE_ACTIVITY = sampleRecord(
  ACTIVITY_COLUMNS,
  { id: "act_sample_1", tenantId: TENANT, typeId: "acttype_sample_1", leadId: LEAD_ID, outcome: null, notes: "Asked for a callback", dueAt: WHEN, isRecurring: false, createdAt: WHEN, updatedAt: WHEN, createdBy: "user_sample_1", createdSource: "USER", updatedBy: "user_sample_1", updatedSource: "USER" },
  {
    duration: null, customFields: {}, customFieldLabels: {}, type: { id: "acttype_sample_1", name: "Call" },
    user: { id: "user_sample_1", name: "Ravi Nair", email: "ravi@example.com" },
    lead: { id: LEAD_ID, name: "Demo Student 1", email: "demo.student1@example.com", company: "Example Traders", status: "New", source: "Website", score: 40, ownerId: "user_sample_1", createdAt: WHEN, updatedAt: WHEN },
    opportunity: null, auditEvents: [],
  },
);

const SAMPLE_TASK = sampleRecord(
  TASK_COLUMNS,
  { id: "task_sample_1", tenantId: TENANT, title: "Call Demo Student 1 back", description: null, status: "OPEN", priority: "MEDIUM", ownerId: "user_sample_1", createdBy: "user_sample_1", leadId: LEAD_ID, dueAt: WHEN, requireCompletionNote: false, metadata: {}, createdAt: WHEN, updatedAt: WHEN },
  { taskId: "task_sample_1" },
);

const SAMPLE_CASE = sampleRecord(CASE_COLUMNS, {
  id: "case_sample_1", tenantId: TENANT, caseNumber: "CS-1001", subject: "Cannot log in", description: "The customer cannot reset their password.", typeId: "casetype_sample_1", statusId: "casestatus_sample_1", priorityId: "casepriority_sample_1", queueId: "casequeue_sample_1", ownerId: "user_sample_1", requesterName: "Demo Student 1", requesterEmail: "demo.student1@example.com", requesterPhone: "+911234567890", relatedLeadId: LEAD_ID, firstResponseDueAt: WHEN, resolutionDueAt: WHEN, reopenedCount: 0, slaPausedTotalMinutes: 0, createdBy: "user_sample_1", createdAt: WHEN, updatedAt: WHEN,
});

function communicationSample(eventType: "SENT" | "FAILED"): Record<string, unknown> {
  const event = { id: "commevt_sample_1", tenantId: TENANT, outboxId: "commout_sample_1", channel: "WHATSAPP", eventType, providerMessageId: "wamid.sample", providerPayload: { providerMessageId: "wamid.sample" }, entityType: "LEAD", entityId: LEAD_ID, occurredAt: WHEN };
  return { communication: event, channel: "WHATSAPP", eventType, entityType: "LEAD", entityId: LEAD_ID };
}

export const WEBHOOK_SAMPLE_RECORDS: Record<WebhookEventType, Record<string, unknown>> = {
  LEAD_CREATED: SAMPLE_LEAD,
  LEAD_UPDATED: { ...SAMPLE_LEAD, status: "Contacted", updatedAt: WHEN },
  OPPORTUNITY_CREATED: SAMPLE_OPPORTUNITY,
  OPPORTUNITY_UPDATED: SAMPLE_OPPORTUNITY,
  STAGE_CHANGED: { ...SAMPLE_OPPORTUNITY, stageId: "stage_sample_2", fromStageId: "stage_sample_1", toStageId: "stage_sample_2", fromStageName: "Qualified", toStageName: "Proposal" },
  ACTIVITY_CREATED: SAMPLE_ACTIVITY,
  ACTIVITY_UPDATED: SAMPLE_ACTIVITY,
  TASK_CREATED: SAMPLE_TASK,
  TASK_UPDATED: SAMPLE_TASK,
  CASE_CREATED: SAMPLE_CASE,
  CASE_ASSIGNED: SAMPLE_CASE,
  CASE_UPDATED: SAMPLE_CASE,
  CASE_COMMENTED: { ...SAMPLE_CASE, comment: { id: "casecomment_sample_1", body: "We have reset the password.", isInternal: false, createdAt: WHEN } },
  CASE_RESOLVED: { ...SAMPLE_CASE, resolvedAt: WHEN, closedAt: WHEN },
  CASE_REOPENED: { ...SAMPLE_CASE, reopenedCount: 1 },
  CASE_STATUS_CHANGED: SAMPLE_CASE,
  CASE_SLA_WARNING: SAMPLE_CASE,
  CASE_SLA_BREACHED: SAMPLE_CASE,
  COMMUNICATION_SENT: communicationSample("SENT"),
  COMMUNICATION_FAILED: communicationSample("FAILED"),
};

export const SAMPLE_SECRET_PLACEHOLDER = "YOUR_WEBHOOK_SECRET";
const SAMPLE_URL = "https://your-server.example.com/webhooks/crm";
const SAMPLE_TIMESTAMP = "1767609600";

function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

// A copy-paste curl. A signed one computes x-webhook-timestamp and x-webhook-signature the way
// receivers must verify them: HMAC-SHA256 of "<timestamp>.<body>" with the signing secret.
export function buildSampleCurl(input: { method: string; url: string; headers: Record<string, string>; body: string | null; signed?: boolean }): string {
  const lines: string[] = [];
  if (input.body !== null) lines.push(`BODY=${shellQuote(input.body)}`);
  if (input.signed) {
    lines.push("TS=$(date +%s)");
    lines.push(`SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac '${SAMPLE_SECRET_PLACEHOLDER}' | sed 's/^.* //')`);
  }
  const parts = [`curl -X ${input.method} ${shellQuote(input.url)}`];
  for (const [name, value] of Object.entries(input.headers)) {
    if (input.signed && name === "x-webhook-timestamp") parts.push(`-H "${name}: $TS"`);
    else if (input.signed && name === "x-webhook-signature") parts.push(`-H "${name}: $SIG"`);
    else parts.push(`-H ${shellQuote(`${name}: ${value}`)}`);
  }
  if (input.body !== null) parts.push(`--data-raw "$BODY"`);
  lines.push(parts.join(" \\\n  "));
  return lines.join("\n");
}

export type SubscriptionWebhookSample = { eventType: WebhookEventType; body: string; headers: Record<string, string>; curl: string };

// What a subscription receives for each event: the body from the same builder deliveries use,
// the same headers (signed with a placeholder secret), the tenant's own phone country.
export async function subscriptionWebhookSamples(tenantId: string, phoneFormat: PhoneFormat): Promise<SubscriptionWebhookSample[]> {
  const country = await getTenantPhoneCountry(tenantId);
  return WEBHOOK_EVENT_TYPES.map((eventType) => {
    const body = buildSubscriptionWebhookBody(eventType, 1, WEBHOOK_SAMPLE_RECORDS[eventType], phoneFormat, country);
    const headers = subscriptionWebhookHeaders(eventType, SAMPLE_TIMESTAMP, body, SAMPLE_SECRET_PLACEHOLDER);
    return { eventType, body, headers, curl: buildSampleCurl({ method: "POST", url: SAMPLE_URL, headers, body, signed: true }) };
  });
}
