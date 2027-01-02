// The addresses a record's page asks for when it opens (FE-01, audit of January 2027). The page asks for all of them at
// once (/leads/<id>/page) and its parts then find their answer waiting (handed-answers.ts). Written once, for the server
// and the browser: an address here must be, letter by letter, the one its part asks for, or the part asks again.

export type RecordPageType = "LEAD" | "OPPORTUNITY";

const queryOf = (values: Record<string, string>) => new URLSearchParams(values).toString();

/** A lead's opportunities, from the server: the newest 100 and how many there are. */
export const leadOpportunitiesPath = (leadId: string) =>
  `/opportunities?limit=100&filters=${encodeURIComponent(JSON.stringify([{ logic: "AND", conditions: [{ field: "leadId", operator: "equals", value: leadId }] }]))}`;
export const recordTasksPath = (type: RecordPageType, id: string) => `/tasks?${type === "LEAD" ? "leadId" : "opportunityId"}=${id}`;
export const recordCasesPath = (type: RecordPageType, id: string) => `/cases?${type === "LEAD" ? "leadId" : "opportunityId"}=${encodeURIComponent(id)}&limit=200`;
export const recordApplicationsPath = (type: RecordPageType, id: string) => `/applications?${type === "LEAD" ? "leadId" : "opportunityId"}=${encodeURIComponent(id)}&limit=200`;
export const contactFlagsPath = (type: RecordPageType, id: string) => `/${type === "LEAD" ? "leads" : "opportunities"}/${encodeURIComponent(id)}/contact-flags`;
export const callScriptPath = (type: RecordPageType, id: string) => `/call-scripts/for-record?recordType=${type}&recordId=${id}`;
export const recommendationsPath = (type: RecordPageType, id: string) => `/next-best-action/recommendations?recordType=${type}&recordId=${id}`;
export const pushAttemptsPath = (type: RecordPageType, id: string) => `/external-integrations/attempts?${queryOf({ [type === "LEAD" ? "leadId" : "opportunityId"]: id })}`;
export const emailComposerPath = (type: RecordPageType, id: string) => `/communications/compose/email?${queryOf({ entityType: type, entityId: id })}`;
/** As the tickets tab asks for them (record-tickets-tab.tsx). */
export const recordTicketsPath = (type: RecordPageType, id: string) => `/internal-tickets?${queryOf({ [type === "LEAD" ? "leadId" : "opportunityId"]: id, sort: "status", dir: "asc", limit: "200" })}`;
export const firstCallsPath = (leadId: string) => `/first-calls/of-lead/${leadId}`;
export const recordPath = (type: RecordPageType, id: string) => `/${type === "LEAD" ? "leads" : "opportunities"}/${id}`;
export const stageHistoryPath = (opportunityId: string) => `/opportunities/${opportunityId}/history`;

/** What this record's page shows of this record. */
export function recordPagePaths(type: RecordPageType, id: string) {
  return {
    record: recordPath(type, id),
    tasks: recordTasksPath(type, id),
    cases: recordCasesPath(type, id),
    applications: recordApplicationsPath(type, id),
    flags: contactFlagsPath(type, id),
    script: callScriptPath(type, id),
    recommendations: recommendationsPath(type, id),
    pushes: pushAttemptsPath(type, id),
    email: emailComposerPath(type, id),
    tickets: recordTicketsPath(type, id),
    ...(type === "LEAD" ? { opportunities: leadOpportunitiesPath(id), firstCalls: firstCallsPath(id) } : { history: stageHistoryPath(id) }),
  } as Record<"record" | "tasks" | "cases" | "applications" | "flags" | "script" | "recommendations" | "pushes" | "email" | "tickets", string>
    & Partial<Record<"opportunities" | "firstCalls" | "history", string>>;
}

/** The workspace's setup the page needs; asked for only when the browser doesn't have it (?setup=1). */
export function recordPageSetupPaths(type: RecordPageType) {
  return {
    layout: "/settings/record-layout",
    fields: `/custom-fields?objectType=${type}`,
    activityTypes: "/activity-types",
    statuses: "/lead-statuses",
    forms: `/forms/available?placement=${type === "LEAD" ? "LEAD_DETAIL" : "OPPORTUNITY_DETAIL"}`,
  };
}
