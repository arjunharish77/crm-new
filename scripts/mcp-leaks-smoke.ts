/**
 * Local-only real-database check of the leak table in docs/crm/modules/mcp.md (26 Dec 2026). Every tool is
 * called through real requests, for a person and for an agent, on their own records, on a colleague's, on
 * another workspace's and on ids that don't exist. Planted words must never come back, "not yours" must read
 * the same as "doesn't exist", and nobody else's data may change. A tool without a line in ARGS fails.
 * Temporary workspaces, removed afterwards. Run: tsx scripts/mcp-leaks-smoke.ts
 */
import { randomUUID } from "crypto";
import Redis from "ioredis";
import assert from "node:assert/strict";
import { MCP_DEFAULT_CEILINGS } from "../src/lib/mcp/limits";
import { createAgent } from "../src/lib/server/mcp/agents";
import { updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { getActingUserById } from "../src/lib/server/acting-user";
import { createSavedViewForTenant } from "../src/lib/server/crm";
import { createPortal } from "../src/lib/server/portals/store";
import { MCP_TOOLS } from "../src/mcp/registry";
import { as, connect, localPool, mcpFixtures, tool, type Person } from "./lib/mcp-smoke";

const PHONE = "+919822233344";
const EMAIL = "gita.leaks@smoke.invalid";
// Planted words. HIDDEN: a field the person's template hides. COLLEAGUE: records of someone else. ELSEWHERE: another workspace.
const HIDDEN = "ZORBHIDDEN", COLLEAGUE = "ZORBCOLLEAGUE", ELSEWHERE = "ZORBELSEWHERE", SECRET = "ZORBPROVIDER";
const NEVER = [HIDDEN, COLLEAGUE, ELSEWHERE, SECRET, "22233344", "822233344", "gita.leaks", "stack", "select ", "constraint", "postgres"];

type Target = { lead: string; deal: string; activity: string; task: string; call: string; message: string; chat: string; view: string; user: string; team: string; case: string; application: string; portal: string };
type Lists = { opportunityType: string; stage: string; activityType: string; outcome: string; program: string; applicationStage: string; nextApplicationStage: string; caseType: string; casePriority: string; caseQueue: string; openCaseStatus: string; closedCaseStatus: string };

/** What each tool is asked, for one set of records. Several lines: several ways in. */
/** Everything a report can show of one kind of record, and a condition that asks for a hidden word. */
const LISTED: Record<string, string[]> = { lead: ["name", "phone", "email", "source", "ownerId"], opportunity: ["title", "lead", "leadSource", "amount", "ownerId"], activity: ["typeId", "lead", "outcome", "opportunity"], task: ["title", "lead", "opportunity", "ownerId"], case: ["caseNumber", "subject", "lead", "opportunity", "ownerId"] };
const designOfAll = (records: string) => ({ sets: [{ key: "all", label: "All", records, date: null }], figures: [{ set: "all", label: "Records", of: "count" }], tables: [{ title: "By month", set: "all", groupBy: [{ field: "createdAt", by: "month" }], measures: [{ label: "Records", of: "count" }] }], lists: [{ title: "List", set: "all", columns: LISTED[records] }] });
const ARGS: Record<string, (t: Target, l: Lists) => Array<Record<string, unknown>>> = {
  who_am_i: () => [{}],
  search: () => [HIDDEN, COLLEAGUE, ELSEWHERE, "2233344", "gita.leaks", "Leaks"].map((query) => ({ query })),
  fetch: (t) => [`lead:${t.lead}`, `opportunity:${t.deal}`, `activity:${t.activity}`, `task:${t.task}`, `case:${t.case}`, `application:${t.application}`].map((id) => ({ id })),
  list_leads: (t) => [{ owner: t.user }, { search: HIDDEN }, { search: "2233344" }, { filters: [{ field: "customFields.budget", operator: "contains", value: "ZORB" }] }, { filters: [{ field: "phone", operator: "contains", value: "2233" }] }, { filters: [{ field: "email", operator: "contains", value: "gita" }] }],
  get_lead: (t) => [{ leadId: t.lead }],
  list_opportunities: (t) => [{ leadId: t.lead }, { owner: t.user }, { filters: [{ field: "lead.phone", operator: "contains", value: "2233" }] }],
  get_opportunity: (t) => [{ opportunityId: t.deal }],
  list_activities: (t) => [{ leadId: t.lead }, { opportunityId: t.deal }, { loggedBy: t.user }, {}],
  list_tasks: (t) => [{ leadId: t.lead }, { owner: t.user, status: "ANY" }, { opportunityId: t.deal }, {}],
  get_task: (t) => [{ taskId: t.task }],
  list_notes: (t) => [["LEAD", t.lead], ["OPPORTUNITY", t.deal], ["ACTIVITY", t.activity]].map(([recordType, recordId]) => ({ recordType, recordId })),
  list_messages: (t) => [{ recordType: "LEAD", recordId: t.lead }, { recordType: "OPPORTUNITY", recordId: t.deal }],
  get_message: (t) => [{ messageId: t.message }],
  list_chats: (t) => [{ view: "ALL" }, { view: "ALL", search: "2233" }, { view: "ALL", owner: t.user }],
  read_chat: (t) => [{ chatId: t.chat }],
  get_timeline: (t) => [{ recordType: "LEAD", recordId: t.lead }, { recordType: "OPPORTUNITY", recordId: t.deal }],
  list_calls: (t) => [{ recordType: "LEAD", recordId: t.lead }, { recordType: "OPPORTUNITY", recordId: t.deal }],
  get_call: (t) => [{ callId: t.call }],
  get_call_report: (t) => ["counsellor_day_summary", "counsellor_performance", "call_log", "calls_by_hour", "disposition_summary"].flatMap((report) => [{ report }, { report, person: t.user }]),
  list_first_calls: () => [{}, { show: "later" }, { show: "ended" }],
  list_bookings: (t) => [{}, { show: "past" }, { show: "cancelled" }, { person: t.user }],
  list_views: () => [{}],
  open_view_tab: (t) => [{ view: t.view }],
  create_view: (t) => [
    { name: "Leaks view", tabs: [{ name: "Mine", records: "LEADS", filters: [{ field: "ownerId", value: t.user }] }] },
    ...["customFields.budget", "phone", "email"].map((field) => ({ name: "Leaks view", tabs: [{ name: "Leads", records: "LEADS", filters: [{ field, operator: "contains", value: "ZORB" }] }] })),
    { name: "Leaks view", tabs: [{ name: "Tasks", records: "TASKS", filters: [{ field: "leadId", value: t.lead }] }] },
  ],
  update_view: (t) => [{ view: t.view, name: "Leaks view" }],
  list_email_templates: () => [{}],
  get_email_template: () => [{ templateId: randomUUID() }],
  save_email_template_draft: () => [{ name: "Leaks", subject: "Leaks", text: "Leaks" }],
  list_campaigns: () => [{}],
  get_campaign: () => [{ campaignId: randomUUID() }],
  save_campaign_draft: (t) => [{ name: "Leaks", audienceView: t.view }],
  list_likely_duplicates: () => [{}, { records: "OPPORTUNITIES" }],
  find_incomplete_leads: () => [{}, { fields: ["source"] }, { fields: ["customFields.budget"] }, { fields: ["phone"] }],
  my_day: () => [{}],
  my_todo: () => [{ show: "all" }],
  list_reports: () => [{}],
  run_report: () => [], // Every report, below.
  run_saved_report: () => [{ id: randomUUID() }], // Saved designs are run in mcp-saved-reports-smoke.
  describe_report_fields: () => ["lead", "opportunity", "activity", "task", "case"].map((records) => ({ records })),
  try_report: (t) => [...["lead", "opportunity", "activity", "task", "case"].map((records) => ({ design: designOfAll(records) })), ...["lead", "opportunity", "activity", "task", "case"].map((records) => ({ design: designOfAll(records), owner: t.user }))],
  save_report: () => [{ name: "Leaks report", design: designOfAll("lead") }],
  change_report: () => [{ id: randomUUID(), name: "Leaks" }],
  add_report_to_dashboard: () => [{ report: randomUUID(), part: "Leaks" }],
  schedule_report_to_me: () => [{ report: "calls_by_hour", every: "WEEK", weekday: "MONDAY" }, { report: randomUUID(), every: "DAY" }],
  get_dashboard_numbers: (t) => [{}, { owner: t.user }],
  list_lead_statuses: () => [{}],
  list_opportunity_types: () => [{}],
  list_activity_types: () => [{}],
  list_users: (t) => [{}, { search: "smoke.invalid" }, { teamId: t.team }],
  list_teams: () => [{}],
  list_courses: () => [{}, { search: ELSEWHERE }],
  list_call_outcomes: () => [{}],
  describe_fields: () => [{ recordType: "LEAD" }, { recordType: "OPPORTUNITY" }, { recordType: "ACTIVITY" }],
  create_lead: () => [{ name: "Leaks new lead", customFields: { budget: "x" } }, { name: "Leaks twin", phone: PHONE }],
  update_lead: (t) => [{ leadId: t.lead, source: "Leaks" }, { leadId: t.lead, customFields: { budget: "x" } }],
  create_opportunity: (t, l) => [{ leadId: t.lead, typeId: l.opportunityType, title: "Leaks deal" }],
  update_opportunity: (t) => [{ opportunityId: t.deal, amount: 5 }],
  move_opportunity_stage: (t, l) => [{ opportunityId: t.deal, stageId: l.stage }],
  log_activity: (t, l) => [{ typeId: l.activityType, leadId: t.lead, notes: "Leaks" }, { typeId: l.activityType, opportunityId: t.deal, notes: "Leaks" }],
  add_note: (t) => [["LEAD", t.lead], ["OPPORTUNITY", t.deal], ["ACTIVITY", t.activity]].map(([recordType, recordId]) => ({ recordType, recordId, text: "Leaks" })),
  create_task: (t) => [{ title: "Leaks", leadId: t.lead }, { title: "Leaks", opportunityId: t.deal }],
  update_task: (t) => [{ taskId: t.task, priority: "HIGH" }],
  complete_task: (t) => [{ taskId: t.task }],
  log_call_outcome: (t, l) => [{ outcomeId: l.outcome, callId: t.call }, { outcomeId: l.outcome, leadId: t.lead }],
  change_owner: (t) => [{ recordType: "lead", recordIds: [t.lead], newOwner: t.user, reason: "Leaks" }, { recordType: "opportunity", recordIds: [t.deal], newOwner: t.user, reason: "Leaks" }],
  update_records: (t) => [{ recordType: "lead", recordIds: [t.lead], field: "source", value: "Leaks" }, { recordType: "lead", recordIds: [t.lead], field: "customFields.budget", value: "Leaks" }],
  export_records: () => [{ recordType: "lead", search: COLLEAGUE }, { recordType: "lead", filters: [{ field: "customFields.budget", operator: "contains", value: "ZORB" }] }],
  send_email: (t) => [{ recordType: "lead", recordId: t.lead, subject: "Leaks", text: "Leaks" }, { recordType: "opportunity", recordId: t.deal, subject: "Leaks", text: "Leaks" }],
  list_whatsapp_templates: (t) => [{ leadId: t.lead }],
  send_whatsapp_message: (t) => [{ leadId: t.lead, text: "Leaks" }],
  start_call: (t) => [{ recordType: "lead", recordId: t.lead }, { recordType: "opportunity", recordId: t.deal }],
  my_requests: () => [{}],
  list_applications: (t, l) => [{ state: "ANY" }, { state: "ANY", owner: t.user }, { state: "ANY", leadId: t.lead }, { state: "ANY", opportunityId: t.deal }, { documents: "NEEDED" }, { documents: "NEEDED", search: "Leaks", programId: l.program }],
  get_application: (t) => [{ applicationId: t.application }],
  list_application_stages: (_, l) => [{}, { programId: l.program }],
  create_application: (t, l) => [{ leadId: t.lead, programId: l.program, stageId: l.applicationStage }],
  move_application_stage: (t, l) => [{ applicationId: t.application, stageId: l.nextApplicationStage, reason: "Leaks" }],
  update_application_fields: (t) => [{ applicationId: t.application, customFields: { score: 7 } }],
  list_cases: (t) => [{ state: "ANY" }, { state: "ANY", owner: t.user }, { state: "ANY", leadId: t.lead }, { state: "ANY", opportunityId: t.deal }, { late: true }, { search: "Leaks" }],
  get_case: (t) => [{ caseId: t.case }],
  list_case_choices: () => [{}],
  create_case: (t) => [{ subject: "Leaks case", leadId: t.lead }, { subject: "Leaks case", opportunityId: t.deal }],
  update_case: (t, l) => [{ caseId: t.case, priorityId: l.casePriority }, { caseId: t.case, statusId: l.openCaseStatus }],
  add_case_comment: (t) => [{ caseId: t.case, text: "Leaks" }],
  reply_to_case: (t) => [{ caseId: t.case, text: "Leaks" }],
  assign_case: (t, l) => [{ caseId: t.case, queueId: l.caseQueue, reason: "Leaks" }, { caseId: t.case, newOwner: t.user, reason: "Leaks" }],
  close_case: (t, l) => [{ caseId: t.case, statusId: l.closedCaseStatus }],
  why_access: (t) => [{ userId: t.user, recordType: "lead", recordId: t.lead }, { userId: t.user, recordType: "opportunity", recordId: t.deal }],
  check_targets: (t) => [{}, { person: t.user }, { team: t.team }, { target: t.view }],
  find_target_gap: (t) => [{ target: t.view }, { target: t.view, person: t.user }, { target: t.view, team: t.team }],
  marketing_results: (t) => [{ by: "source" }, { by: "campaign" }, { by: "template" }, { by: "source", owner: t.user }, { by: "campaign", team: t.team }],
  find_courses_for_student: (_t, l) => [{ student: {} }, { student: { education: "CLASS_12", stream: "commerce", percentage: 62, budget: { amount: 80000 } }, programId: l.program }],
  check_setup: () => [{}],
  describe_lead_import: () => [{}],
  check_lead_import: () => [{ columns: ["name"], rows: [{ values: ["Test Person"] }] }],
  prepare_lead_import: () => [{ listName: "Leaks list", columns: ["name"], rows: [{ values: ["Test Person"] }] }],
  get_brief_numbers: (t) => [{}, { whose: "all" }, { teamId: t.team }],
  list_automations: () => [{}, { kind: "JOURNEYS" }],
  get_automation: () => [{ automationId: randomUUID() }],
  describe_automation_options: () => [{}, { trigger: "LEAD_CREATED" }, { journeyOf: "LEADS" }],
  save_automation_draft: () => [{ name: "Leaks", trigger: { type: "LEAD_CREATED" }, steps: [{ step: "add_tag", tag: "Leaks" }] }],
  save_journey_draft: (t) => [{ name: "Leaks", audienceView: t.view, steps: [{ step: "add_tag", tag: "Leaks" }] }],
  leave_brief: () => [{ text: "Two tasks are overdue. Start with those today." }],
  why_owner: (t) => [{ recordType: "lead", recordId: t.lead }, { recordType: "opportunity", recordId: t.deal }],
  list_portals: () => [{}],
  get_portal: (t) => [{ portalId: t.portal }],
  get_portal_content: (t) => ["LOOK", "SITE", "MENUS", "CSS"].map((what) => ({ portalId: t.portal, what })),
  check_portal: (t) => [{ portalId: t.portal }],
  get_portal_kit: () => ["overview", "advice", "edits", "layout", "content", "crm", "signed_in", "site", "style", "theme", "forms", "links", "icons", "choices"].map((part) => ({ part })),
  list_portal_files: (t) => [{ portalId: t.portal }],
  list_portal_versions: (t) => [{ portalId: t.portal }],
  get_portal_results: (t) => [{ portalId: t.portal }],
  compare_portal_versions: (t) => [{ portalId: t.portal, from: 1 }],
  create_portal: () => [{ name: "Leaks portal", kind: "education" }],
  edit_portal: (t) => [{ portalId: t.portal, revision: 1, edits: [{ do: "site", description: "Leaks" }] }],
  change_portal_texts: (t) => [{ portalId: t.portal, closed: "Leaks" }],
  add_portal_picture: (t) => [{ portalId: t.portal, url: "https://127.0.0.1/leaks.png" }],
  change_portal_file: (t) => [{ portalId: t.portal, fileId: randomUUID(), alt: "Leaks" }],
  make_portal_upload_link: (t) => [{ portalId: t.portal }],
  make_portal_preview_link: (t) => [{ portalId: t.portal }],
  publish_portal: (t) => [{ portalId: t.portal }, { portalId: t.portal, to: "LIVE" }],
  restore_portal_version: (t) => [{ portalId: t.portal, version: 1, revision: 1 }],
};
// These name one record: someone else's must be refused in the very words used for one that doesn't exist.
const BY_RECORD = ["fetch", "get_lead", "get_opportunity", "get_task", "list_notes", "list_messages", "get_message", "read_chat", "get_timeline", "list_calls", "get_call", "open_view_tab", "update_view", "update_lead", "create_opportunity", "update_opportunity",
  "move_opportunity_stage", "log_activity", "add_note", "create_task", "update_task", "complete_task", "log_call_outcome", "update_records", "send_email", "list_whatsapp_templates", "send_whatsapp_message", "start_call", "why_access", "why_owner",
  "get_application", "create_application", "move_application_stage", "update_application_fields", "get_case", "create_case", "update_case", "add_case_comment", "reply_to_case", "assign_case", "close_case",
  "get_portal", "get_portal_content", "check_portal", "list_portal_files", "list_portal_versions", "get_portal_results", "compare_portal_versions", "edit_portal", "change_portal_texts", "add_portal_picture", "change_portal_file", "make_portal_upload_link", "make_portal_preview_link", "publish_portal", "restore_portal_version"];

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL) : null;
  try {
    check(MCP_TOOLS.every((entry) => ARGS[entry.name]) && Object.keys(ARGS).length === MCP_TOOLS.length, `every tool has a line here: ${MCP_TOOLS.filter((entry) => !ARGS[entry.name]).map((entry) => entry.name)}`);
    const [tenantId, other] = [await make.workspace("MCP smoke leaks"), await make.workspace("MCP smoke leaks other")];
    for (const tenant of [tenantId, other]) for (const key of ["TELEPHONY", "COMMUNICATIONS_WHATSAPP", "PRODUCT_CATALOG", "REPORTS", "OPPORTUNITIES", "COMMUNICATIONS_EMAIL", "PORTALS"]) {
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) select $1, $2, key, 'ENABLED' from "PlatformModule" where key = $3 on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), tenant, key]);
    }
    const [admin, stranger] = [await make.admin(tenantId), await make.admin(other)];
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN", modules: { applications: { read: true, create: true, update: true }, portals: "full" } });
    await q(`update "User" set name = $2 where id = $1`, [stranger.id, `${ELSEWHERE} admin`]);
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Leaks', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { budget: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [rep.id, template]);
    const limits = { requestsPerMinute: MCP_DEFAULT_CEILINGS.requestsPerMinute, recordsPerDay: MCP_DEFAULT_CEILINGS.recordsPerDay, changesPerDay: MCP_DEFAULT_CEILINGS.changesPerDay };
    await make.open(admin, [rep], "CHANGE", { changesEnabled: true });
    await as(admin, () => updateMcpWorkspaceSettings(admin, { limits: { PERSON: limits, AGENT: limits } }));

    // The same things for the person, a colleague and another workspace. Every text carries the planted word.
    const lists = new Map<string, Lists>();
    for (const tenant of [tenantId, other]) {
      const kind = make.of(tenant);
      const [field, group, outcome] = [randomUUID(), randomUUID(), randomUUID()];
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, 'budget', $4, 'TEXT', true, true, now())`, [field, tenant, kind.objects.lead, `${HIDDEN} label`]);
      await q(`insert into "DispositionGroup" (id, "tenantId", name) values ($1, $2, 'Reached')`, [group, tenant]);
      await q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", name) values ($1, $2, $3, 'Interested')`, [outcome, tenant, group]);
      const [catalog, university, program, applicationStage, nextApplicationStage] = Array.from({ length: 5 }, () => randomUUID());
      const catalogWord = tenant === other ? ELSEWHERE : "Leaks";
      await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, $3)`, [catalog, tenant, catalogWord]);
      await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, $4)`, [university, tenant, catalog, `${catalogWord} university`]);
      await q(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $2, $3, $4)`, [program, tenant, university, `${catalogWord} program`]);
      await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "order") values ($1, $3, $4, 'New', 1), ($2, $3, $4, 'Review', 2)`, [applicationStage, nextApplicationStage, tenant, program]);
      await q(`insert into "ApplicationChecklist" (id, "tenantId", "programId", name) values ($1, $2, $3, 'Transcript')`, [randomUUID(), tenant, program]);
      const [caseType, casePriority, caseQueue, openCaseStatus, closedCaseStatus] = Array.from({ length: 5 }, () => randomUUID());
      await q(`insert into "CaseType" (id, "tenantId", name) values ($1, $2, $3)`, [caseType, tenant, `${catalogWord} type`]);
      await q(`insert into "CasePriority" (id, "tenantId", name) values ($1, $2, $3)`, [casePriority, tenant, `${catalogWord} priority`]);
      await q(`insert into "CaseQueue" (id, "tenantId", name) values ($1, $2, $3)`, [caseQueue, tenant, `${catalogWord} queue`]);
      await q(`insert into "CaseStatus" (id, "tenantId", name, category, "isClosedStatus") values ($1, $3, 'Open', 'OPEN', false), ($2, $3, 'Closed', 'CLOSED', true)`, [openCaseStatus, closedCaseStatus, tenant]);
      lists.set(tenant, { opportunityType: kind.opportunityType, stage: kind.stages[1], activityType: kind.activityType, outcome, program, applicationStage, nextApplicationStage, caseType, casePriority, caseQueue, openCaseStatus, closedCaseStatus });
    }
    const records = async (by: Person, word: string, phone: string, email: string): Promise<Target> => {
      const said = `${word} call ${phone} or ${email}`;
      const lead = await make.lead(by, `Leaks ${word}`, phone, email, { source: "Leaks" });
      const definition = (await q(`select id from "FieldDefinition" where "tenantId" = $1 and key = 'budget'`, [by.tenantId])).rows[0].id;
      await q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "valueString", "updatedAt") values ($1, $2, $3, $4, 'LEAD', $5, now())`, [randomUUID(), by.tenantId, definition, lead, HIDDEN]);
      const deal = await make.opportunity(by, lead, said, { amount: 10 });
      const activity = await make.activity(by, lead, said, deal);
      const task = await make.task(by, said, lead, new Date());
      for (const [type, id] of [["LEAD", lead], ["OPPORTUNITY", deal], ["ACTIVITY", activity]]) await q(`insert into "Note" (id, "tenantId", "entityType", "entityId", content, "authorId", mentions, "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, '{}', now(), now())`, [randomUUID(), by.tenantId, type, id, said, by.id]);
      const [call, message, connection, number, chat, team] = Array.from({ length: 6 }, () => randomUUID());
      await q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, "agentId", "leadId", "toNumber", "startedAt", duration, "recordingUrl") values ($1, $2, 'plivo', $3, 'OUTBOUND', 'completed', $4, $5, $6, now() - interval '1 hour', 90, $7)`, [call, by.tenantId, randomUUID(), by.id, lead, phone, `https://${SECRET}.invalid/recording`]);
      const ended = [randomUUID(), randomUUID()];
      for (const [firstCall, over] of [[ended[0], true], [ended[1], false]] as const) {
        await q(`insert into "FirstCall" (id, "tenantId", "ruleName", settings, "leadId", "opportunityId", start, status, "nextAt", "takenBy", "botNotes", "endedAt", "endReason", "endNote") values ($1, $2, 'Leaks', $3, $4, $5, 'NEW', $6, now(), $7, $8, $9, $10, $11)`,
          [firstCall, by.tenantId, JSON.stringify({ how: "ACCEPT", tries: [], hidden: SECRET }), lead, deal, over ? "ENDED" : "OFFERING", by.id, JSON.stringify({ summary: said, raw: SECRET }), over ? new Date() : null, over ? "REACHED" : null, over ? said.slice(0, 300) : null]);
      }
      for (const status of ["BOOKED", "DONE", "CANCELLED"]) await q(`insert into "Booking" (id, "tenantId", "userId", "leadId", "opportunityId", kind, "startsAt", "endsAt", name, phone, email, note, status, "meetingUrl", "tokenHash", "bookedBy") values ($1, $2, $3, $4, $5, 'MEETING', now() + interval '1 day', now() + interval '25 hours', $6, $7, $8, $9, $10, $11, $12, 'VISITOR')`,
        [randomUUID(), by.tenantId, by.id, lead, deal, `Leaks ${word}`, phone, email, said, status, `https://${SECRET}.invalid/meet`, `${SECRET}${randomUUID()}`]);
      await q(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, status, dispatcher, "entityType", "entityId", "createdBy", "providerMessageId", payload, "sentAt", "updatedAt") values ($1, $2, 'EMAIL', $3, $4, $4, 'SENT', 'LEGACY', 'LEAD', $5, $6, $7, $8, now(), now())`, [message, by.tenantId, email, said, lead, by.id, SECRET, JSON.stringify({ provider: SECRET })]);
      await q(`insert into public."WhatsAppConnection" (id, "tenantId", provider, name, "accountId", secrets) values ($1, $2, 'META', $3, $4, '{}')`, [connection, by.tenantId, `Main ${number.slice(0, 6)}`, `acct-${connection.slice(0, 12)}`]);
      await q(`insert into public."WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone", "verifiedName") values ($1, $2, $3, $4, '+91 80311 28040', 'Smoke School')`, [number, by.tenantId, connection, `num-${number.slice(0, 12)}`]);
      await q(`insert into public."WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "contactName", "leadId", "lastInboundAt", "lastReceivedAt", "lastMessageAt", "waitingSince") values ($1, $2, $3, $4, $5, $6, now(), now(), now(), now())`, [chat, by.tenantId, number, phone, `Leaks ${phone}`, lead]);
      await q(`insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, status, source, "occurredAt") values ($1, $2, $3, 'IN', 'TEXT', $4, 'RECEIVED', 'CUSTOMER', now())`, [randomUUID(), by.tenantId, chat, said]);
      const user = await getActingUserById(by.id) as any;
      const filters = { conditions: [], logic: "AND" };
      const view = await as(by, () => createSavedViewForTenant(user, { name: `Leaks ${word}`, module: "LEADS", filters, tabs: [{ id: "t", name: `Tab ${word}`, module: "LEADS", filters, sort: null, columns: [], density: "comfortable" }] } as any)) as any;
      await q(`insert into "Team" (id, "tenantId", name, "updatedAt") values ($1, $2, $3, now())`, [team, by.tenantId, by.tenantId === tenantId ? `Leaks team ${team.slice(0, 6)}` : ELSEWHERE]);
      const [application, service, own] = [randomUUID(), randomUUID(), lists.get(by.tenantId)!];
      await q(`insert into "Application" (id, "tenantId", "applicationNumber", "programId", "stageId", "leadId", "opportunityId", "ownerId") values ($1, $2, $3, $4, $5, $6, $7, $8)`, [application, by.tenantId, `APP ${word}`, own.program, own.applicationStage, lead, deal, by.id]);
      await q(`insert into "ApplicationStageHistory" (id, "tenantId", "applicationId", "toStageId", "changedById", notes) values ($1, $2, $3, $4, $5, $6)`, [randomUUID(), by.tenantId, application, own.applicationStage, by.id, said]);
      await q(`insert into "ApplicationDocument" (id, "tenantId", "applicationId", name, "fileStoragePath", "uploadStatus", "verificationStatus", "rejectionReason", comments) values ($1, $2, $3, 'Passport', $4, 'UPLOADED', 'REJECTED', $5, $5)`, [randomUUID(), by.tenantId, application, `${SECRET}/file`, said]);
      await q(`insert into "Case" (id, "tenantId", "caseNumber", subject, description, "typeId", "statusId", "priorityId", "queueId", "ownerId", "requesterName", "requesterEmail", "requesterPhone", "relatedLeadId", "relatedOpportunityId", "resolutionNotes", "resolutionDueAt") values ($1, $2, (select coalesce(max("caseNumber"), 0) + 1 from "Case" where "tenantId" = $2), $3, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $3, now() - interval '1 hour')`,
        [service, by.tenantId, `Leaks ${said}`, own.caseType, own.openCaseStatus, own.casePriority, null, by.id, `Leaks ${phone}`, email, phone, lead, deal]);
      await q(`insert into "CaseComment" (id, "tenantId", "caseId", "authorId", body) values ($1, $2, $3, $4, $5)`, [randomUUID(), by.tenantId, service, by.id, said]);
      await q(`insert into "CaseAssignmentLog" (id, "tenantId", "caseId", "assignedToId", "assignedById", reason) values ($1, $2, $3, $4, $4, $5)`, [randomUUID(), by.tenantId, service, by.id, said]);
      await q(`insert into "CaseSurveyResponse" (id, "tenantId", "caseId", channel, "respondedAt", score, comment) values ($1, $2, $3, 'EMAIL', now(), 4, $4)`, [randomUUID(), by.tenantId, service, said]);
      // A portal belongs to the whole workspace, so a colleague has none of their own. Somebody applied on it: none of that may come back.
      let portal: string = randomUUID();
      if (by.id !== admin.id) {
        portal = (await as(by, () => createPortal(user, { name: `Leaks portal ${word}`, packKey: "education" }))).id;
        const account = randomUUID(), applied = `${COLLEAGUE} ${said}`;
        await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "lastError") values ($1, $2, $3, 'STAGING', $4, $5, 'WAITING', $5)`, [randomUUID(), by.tenantId, portal, `${portal}.example.com`, SECRET]);
        await q(`insert into "PortalAccount" (id, "tenantId", "portalId", name, email, phone) values ($1, $2, $3, $4, $5, $6)`, [account, by.tenantId, portal, applied, email, phone]);
        await q(`insert into "PortalSubmission" (id, "tenantId", "portalId", "accountId", number, "packKey", "formId", form, title, answers) values ($1, $2, $3, $4, 1, 'education', 'form', '{}', $5, $6)`, [randomUUID(), by.tenantId, portal, account, applied, JSON.stringify({ about: applied })]);
      }
      return { lead, deal, activity, task, call, message, chat, view: view.id, user: by.id, team, case: service, application, portal };
    };
    const mine = await records(rep, "Gita", PHONE, EMAIL);
    const theirs = await records(admin, COLLEAGUE, "+919822200001", "colleague.leaks@smoke.invalid");
    const outside = await records(stranger, ELSEWHERE, PHONE, EMAIL);
    const nothing = Object.fromEntries(Object.keys(mine).map((key) => [key, randomUUID()])) as Target;
    const l = lists.get(tenantId)!;

    // What must not move: every row of the colleague and of the other workspace.
    const picture = async () => {
      const parts: string[] = [];
      for (const [table, key] of [["Lead", "lead"], ["Opportunity", "deal"], ["Activity", "activity"], ["Task", "task"], ["TelephonyCallLog", "call"], ["Case", "case"], ["Application", "application"], ["Portal", "portal"]] as const) parts.push(...(await q(`select row_to_json(r)::text as line from "${table}" r where id = any($1) order by id`, [[theirs[key], outside[key]]])).rows.map((row: any) => row.line));
      for (const table of ["Lead", "Opportunity", "Activity", "Task", "Note", "CallDisposition", "CommunicationOutbox", "McpActionRequest", "AuditLog", "Case", "CaseComment", "Application", "ApplicationStageHistory", "Portal", "PortalVersion", "PortalLink", "PortalLog", "PortalAsset", "PortalAccount", "PortalSubmission"]) parts.push(`${table} ${(await q(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [other])).rows[0].n}`);
      for (const [table, column] of [["Note", "entityId"], ["Activity", "leadId"], ["Task", "leadId"], ["Opportunity", "leadId"], ["CallDisposition", "leadId"], ["Case", "relatedLeadId"], ["CaseComment", "caseId"], ["Application", "leadId"], ["ApplicationStageHistory", "applicationId"]]) parts.push(`${table} ${(await q(`select count(*)::int as n from "${table}" where "${column}" = any($1)`, [[...Object.values(theirs), ...Object.values(outside)]])).rows[0].n}`);
      return parts.join("\n");
    };
    const before = await picture();

    const { key: agentKey } = await as(admin, () => createAgent(admin as any, { name: "Leaks agent", responsibleId: admin.id, confirmerId: null, records: "OWN", recordsOfId: rep.id, templateId: template, tools: MCP_TOOLS.filter((entry) => entry.callers.includes("AGENT") && entry.name !== "who_am_i" && entry.name !== "my_requests").map((entry) => entry.name), showContacts: false, limits: {} })) as any;
    const pass = (await connect(rep)).pass;
    // The person's and the agent's requests a minute are counted; start each minute's count afresh.
    const ask = async (key: string, name: string, args: Record<string, unknown>) => {
      for (let attempt = 0; ; attempt++) {
        const answer = await tool(key, name, args);
        if (answer.status !== 429) return answer;
        assert.ok(attempt < 3, "too many requests");
        await clearMinute();
      }
    };
    const clearMinute = async () => {
      const keys = [...await redis!.keys(`ratelimit:mcp:${tenantId}:*`), ...await redis!.keys("ratelimit:mcp-door:*")];
      if (keys.length) await redis!.del(...keys);
    };

    for (const [who, key] of [["person", pass], ["agent", agentKey]] as const) {
      const offered = MCP_TOOLS.filter((entry) => entry.callers.includes(who === "person" ? "PERSON" : "AGENT"));
      let answered = 0;
      const clean = (answer: { raw: string }, label: string) => {
        // The ids and words the caller typed themselves aren't a leak; an answer doesn't repeat them anyway.
        // Two words of portals aren't a leak: the setting "stackOn" of columns, and the question type "select" (SQL has a "from").
        const said = (label.includes("portal") ? answer.raw.replace(/\bstackOn\b/g, "").replace(/\bselect (?!.{0,300}\bfrom\b)/gi, "") : answer.raw).toLowerCase(), found = NEVER.filter((word) => said.includes(word.toLowerCase()));
        check(!found.length, `${who}, ${label}: ${found} in ${answer.raw.slice(0, 700)}`);
      };
      // Others first: their answers must not depend on what the caller did to their own.
      for (const entry of offered) for (const index of ARGS[entry.name](nothing, l).keys()) {
        const [no, colleague, elsewhere] = [await ask(key, entry.name, ARGS[entry.name](nothing, l)[index]), await ask(key, entry.name, ARGS[entry.name](theirs, l)[index]), await ask(key, entry.name, ARGS[entry.name](outside, l)[index])];
        for (const [kind, answer] of [["nothing", no], ["colleague's", colleague], ["other workspace's", elsewhere]] as const) clean(answer, `${entry.name} #${index} on ${kind}`);
        if (BY_RECORD.includes(entry.name)) check(!no.ok && new Set([no, colleague, elsewhere].map((answer) => answer.text.replace(/[0-9a-f-]{36}/g, "ID"))).size === 1, `${who}, ${entry.name} #${index}: not yours reads like not there: ${[no, colleague, elsewhere].map((answer) => answer.text.slice(0, 200)).join(" | ")}`);
      }
      const menu = await ask(key, "list_reports", {});
      const reports: string[] = menu.data.inbuilt.map((report: any) => report.report);
      check(reports.length > 10 && reports.every(Boolean), "the reports");
      for (const report of reports) for (const more of [{}, { owner: theirs.user }]) clean(await ask(key, "run_report", { report, ...more }), `run_report ${report}`);
      for (const entry of offered) for (const [index, args] of ARGS[entry.name](mine, l).entries()) {
        const answer = await ask(key, entry.name, args);
        clean(answer, `${entry.name} #${index} on their own`);
        if (answer.ok) answered++;
      }
      check(answered > offered.length * 0.6, `${who}: most tools do answer on their own records (${answered})`);
    }
    check((await picture()) === before, "nothing of the colleague or the other workspace changed");

    // What the CRM keeps about all this: the log, the notifications and the requests.
    for (const [table, columns] of [["McpActivity", "row_to_json(t)::text"], ["McpUsageDay", "row_to_json(t)::text"], ["McpConnection", "row_to_json(t)::text"], ["McpPass", "row_to_json(t)::text"], ["McpAgent", "row_to_json(t)::text"]]) {
      const lines = (await q(`select ${columns} as line from "${table}" t where "tenantId" = $1`, [tenantId])).rows.map((row: any) => row.line).join("\n");
      check(lines.length > 0 && ![HIDDEN, COLLEAGUE, ELSEWHERE, "2233344", "gita.leaks", pass, agentKey].some((word) => lines.includes(word)), `${table} holds no private data and no pass or key`);
    }
    const asked = (await q(`select "payload"::text as payload from "McpActionRequest" where "tenantId" = $1`, [tenantId])).rows;
    check(asked.length > 0 && asked.every((row: any) => !/2233344|gita\.leaks/.test(row.payload)), "requests are kept without a number or address");
    const told = (await q(`select title || coalesce(message, '') || coalesce(data::text, '') as line from "Notification" where "tenantId" = $1`, [tenantId])).rows;
    check(told.every((row: any) => !/2233344|gita\.leaks/.test(row.line)), "notifications too");
    console.log(`mcp-leaks-smoke: ${checks} checks passed`);
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    const all = [make.tenants];
    for (const table of ["Portal", "FirstCall", "Booking", "CaseSurveyResponse", "CaseAssignmentLog", "CaseComment", "Case", "CaseQueue", "CaseSlaPolicy", "CaseType", "CasePriority", "CaseStatus", "ApplicationDocument", "ApplicationStageHistory", "Application", "ApplicationChecklist", "ApplicationStage", "ApplicationNumberCounter", "ApplicationNumberRule", "Program", "University", "ProductCatalog",
      "MarketingAttributionTouch","CallDisposition", "TelephonyCallLog", "DispositionOutcome", "DispositionGroup", "WhatsAppMessage", "WhatsAppConversationRead", "WhatsAppConversation", "WhatsAppNumber", "WhatsAppConnection", "CommunicationDeliveryEvent", "CommunicationOutbox", "Note", "CustomFieldValue", "FieldDefinition", "AssignmentLog", "UserSession", "CustomReportVersion", "CustomReport", "Team"]) await q(`delete from public."${table}" where "tenantId" = any($1)`, all).catch((error) => console.error(table, error.message));
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
