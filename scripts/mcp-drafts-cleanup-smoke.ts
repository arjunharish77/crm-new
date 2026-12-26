/**
 * Local-only real-database check of three groups of AI-app tools (27 Dec 2026, docs/crm/modules/mcp.md):
 * saved views, email templates and campaigns as drafts, and data clean-up. It uses them as an AI app does,
 * and tries what must not work: changing anything that isn't a draft, sending, reading a hidden field through
 * a view, other people's and other workspaces' records. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/mcp-drafts-cleanup-smoke.ts
 */
import { randomUUID } from "crypto";
import { createRequire } from "module";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Client } from "pg";
import { MCP_DEFAULT_CEILINGS } from "../src/lib/mcp/limits";
import { getActingUserById } from "../src/lib/server/acting-user";
import { requestCampaignTransition } from "../src/lib/server/communication-campaigns";
import { createSavedViewForTenant } from "../src/lib/server/crm";
import { updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { draftsModule } from "../src/mcp/modules/drafts";
import { as, connect, localPool, mcpFixtures, rpc, tool, type Person } from "./lib/mcp-smoke";

const NOT_THERE = "Not found, or this account can't open it.";
const NOT_FOR_YOU = "This tool isn't available to this account.";
const PHONE = "+919833344455";
const EMAIL = "asha.drafts@smoke.invalid";

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  try {
    const [tenantId, other] = [await make.workspace("MCP smoke drafts"), await make.workspace("MCP smoke drafts other")];
    for (const tenant of [tenantId, other]) for (const key of ["OPPORTUNITIES", "MARKETING", "DATA_PLATFORM", "COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_CAMPAIGNS"]) {
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenant, key]);
    }
    const [admin, stranger] = [await make.admin(tenantId), await make.admin(other)];
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN" });
    const colleague = await make.person(tenantId, "colleague", { recordAccess: "OWN" });
    const manager = await make.person(tenantId, "manager", { recordAccess: "OWN", modules: { leads: "write", views: "write" }, emailCampaignsManage: true });
    const reader = await make.person(tenantId, "reader", { recordAccess: "OWN", modules: { views: "read", leads: "read" } });
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Hides', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { budget: "hidden", company: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [rep.id, template]);
    const limits = { PERSON: { requestsPerMinute: MCP_DEFAULT_CEILINGS.requestsPerMinute, recordsPerDay: MCP_DEFAULT_CEILINGS.recordsPerDay, changesPerDay: MCP_DEFAULT_CEILINGS.changesPerDay } };
    await make.open(admin, [admin, rep, colleague, manager, reader], "CHANGE", { changesEnabled: true });
    await as(admin, () => updateMcpWorkspaceSettings(admin, { limits }));
    await make.open(stranger, [], "READ", {});
    const custom: Record<string, string> = {};
    for (const [key, label] of [["budget", "Budget"], ["course", "Course"], ["cf_pan", "PAN number"], ["cf_9", "Parent mobile"]]) {
      custom[key] = randomUUID();
      await q(`insert into "FieldDefinition" (id, "tenantId", "objectId", key, label, type, "isCustom", "isActive", "updatedAt") values ($1, $2, $3, $4, $5, 'TEXT', true, true, now())`, [custom[key], tenantId, make.of(tenantId).objects.lead, key, label]);
    }
    const asha = await make.lead(rep, "Asha Drafts", PHONE, EMAIL, { source: "Website", status: "NEW", score: 90 });
    const bina = await make.lead(rep, "Bina Drafts", null, null, { source: null, status: "NEW", score: 10 });
    const hidden = await make.lead(colleague, "Zorbcolleague", PHONE, EMAIL, { source: null, score: 95 });
    const away = await make.lead(stranger, "Zorbelsewhere", PHONE, EMAIL, { source: null });
    await q(`insert into "CustomFieldValue" (id, "tenantId", "fieldDefinitionId", "recordId", "objectType", "valueString", "updatedAt") values ($1, $2, $3, $4, 'LEAD', 'MBA', now())`, [randomUUID(), tenantId, custom.course, asha]);
    await make.task(rep, "Call Asha", asha, new Date(Date.now() - 3_600_000));

    const pass = Object.fromEntries(await Promise.all(Object.entries({ admin, rep, colleague, manager, reader }).map(async ([name, who]) => [name, (await connect(who)).pass]))) as Record<"admin" | "rep" | "colleague" | "manager" | "reader", string>;
    const names = async (key: string) => ((await rpc(key, "tools/list")).json.result.tools as Array<{ name: string }>).map((entry) => entry.name);
    const works = async (key: string, name: string, args: Record<string, unknown>) => {
      const answer = await tool(key, name, args);
      check(answer.ok, `${name} works: ${answer.text.slice(0, 500)} ${answer.status}`);
      return answer.data;
    };
    const refuses = async (key: string, name: string, args: Record<string, unknown>, words: RegExp | string, label: string) => {
      const answer = await tool(key, name, args);
      check(!answer.ok && (typeof words === "string" ? answer.text === words : words.test(answer.text)), `${label}: ${answer.text.slice(0, 500)} ${answer.status}`);
      return answer.text;
    };

    // --- Who is offered what ---
    const DRAFT_TOOLS = draftsModule.tools.map((entry) => entry.name);
    const offered = { admin: await names(pass.admin), rep: await names(pass.rep), manager: await names(pass.manager), reader: await names(pass.reader) };
    check([...DRAFT_TOOLS, "list_likely_duplicates", "create_view"].every((name) => offered.admin.includes(name)), "an admin has them all");
    check(![...DRAFT_TOOLS, "list_likely_duplicates"].some((name) => offered.rep.includes(name)) && offered.rep.includes("find_incomplete_leads"), "a counsellor has no templates, campaigns or duplicates");
    check(["save_campaign_draft", "list_email_templates", "get_campaign"].every((name) => offered.manager.includes(name)) && !offered.manager.includes("save_email_template_draft") && !offered.manager.includes("list_likely_duplicates"), "a campaign manager makes campaigns, not templates");
    check(offered.reader.includes("list_views") && !offered.reader.includes("create_view") && !offered.reader.includes("update_view"), "who only reads views can't save one");
    for (const name of [...DRAFT_TOOLS, "list_likely_duplicates"]) await refuses(pass.rep, name, {}, NOT_FOR_YOU, `${name} is closed to a counsellor`);

    // --- Saved views ---
    const views = async () => (await q(`select id, name, "createdBy", "isPublic", config from "CustomReport" where "tenantId" = $1 and "chartType" = 'SAVED_VIEW' order by "createdAt", id`, [tenantId])).rows;
    const made = await works(pass.rep, "create_view", {
      name: "Hot leads", tabs: [
        { name: "Hot", records: "LEADS", filters: [{ field: "score", operator: "greater_than", value: 50 }, { field: "ownerId", value: "@me" }], sort: "score" },
        { name: "MBA or website", records: "LEADS", filters: [{ field: "customFields.course", value: "MBA" }, { field: "source", operator: "in", value: ["Website"] }], match: "any" },
        { name: "Late", records: "TASKS", filters: [{ field: "due", value: "overdue" }], sort: "dueAt", direction: "asc" },
      ],
    });
    check(made.view.tabs.map((tab: any) => tab.total).join() === "1,1,1", `each tab counts this person's records: ${JSON.stringify(made.view.tabs)}`);
    const [stored] = await views();
    check(stored.createdBy === rep.id && stored.isPublic === false && stored.config.scope === "PRIVATE" && !stored.config.sharedUserIds.length, "the view is private to its maker");
    check(stored.config.tabs[0].filters.conditions[1].field === "ownerSegment" && stored.config.tabs[0].filters.conditions.every((entry: any) => entry.id), "it is stored as the CRM's editor stores it");
    const opened = await works(pass.rep, "open_view_tab", { view: made.view.id });
    check(opened.rows.length === 1 && opened.rows[0].id === asha && opened.sort === "score" && opened.filters[1].value === "@me", "it opens again, with its filters in the list tools' words");
    check(!(await tool(pass.colleague, "list_views")).text.includes("Hot leads") && !(await tool(pass.admin, "list_views")).text.includes("Hot leads"), "nobody else sees it");

    const view = (...filters: Array<Record<string, unknown>>) => ({ name: "Not saved", tabs: [{ name: "Tab", records: "LEADS", filters }] });
    const missing = await refuses(pass.rep, "create_view", view({ field: "lastActivityAt", operator: "before", value: "@last_7_days" }, { field: "score", operator: "greater_than", value: 1 }, { field: "tags", operator: "includes_any", value: ["x"] }), /lastActivityAt, tags/, "every condition a view can't hold is named");
    check(!/budget|cf_pan|cf_9|company|phone|email/i.test(missing), `the fields it offers leave out what is hidden: ${missing}`);
    const hiddenWords = new Set<string>();
    for (const field of ["customFields.budget", "company", "customFields.cf_pan", "customFields.cf_9", "phone", "email", "customFields.nosuchfield"]) for (const operator of ["contains", "is_empty"]) {
      const said = await refuses(pass.rep, "create_view", view({ field, operator, ...(operator === "contains" ? { value: "a" } : {}) }), /can't be filtered by/, `a view can't test ${field}`);
      hiddenWords.add(said.replace(field, "FIELD"));
    }
    check(hiddenWords.size === 1, "a hidden field reads like one that doesn't exist");
    await refuses(pass.rep, "create_view", { name: "Not saved", tabs: [{ name: "Tab", records: "LEADS", sort: "company" }] }, /can be sorted by/, "nor is a hidden field sorted by");
    await refuses(pass.rep, "create_view", { name: "Not saved", tabs: [{ name: "Tab", records: "ACTIVITIES", filters: [{ field: "notes", operator: "contains", value: "a" }] }] }, /can't be filtered by notes/, "activity text stays unsearchable where it is held back");
    await refuses(pass.rep, "create_view", view({ field: "status", operator: "contains", value: "N" }), /status takes equals/, "an operator the editor doesn't have is named");
    await refuses(pass.rep, "create_view", view({ field: "ownerId", operator: "in", value: ["@me", colleague.id] }), /@me only on its own/, "@me in a list");
    await refuses(pass.rep, "create_view", view({ field: "ownerId", value: stranger.id }), /isn't an active user/, "another workspace's person");
    await refuses(pass.rep, "create_view", view({ field: "score", operator: "greater_than" }), /needs a value/, "a condition without a value");
    await refuses(pass.rep, "create_view", view({ field: "score", operator: "greater_than", value: "abc" }), /can't be filtered by "score"/, "a value of the wrong kind");
    for (const leadId of [hidden, away, randomUUID()]) await refuses(pass.rep, "create_view", { name: "Not saved", tabs: [{ name: "Tab", records: "TASKS", filters: [{ field: "leadId", value: leadId }] }] }, NOT_THERE, "tasks of a lead they can't open");
    await refuses(pass.rep, "create_view", { ...view(), scope: "SHARED" }, /unknown input/, "sharing isn't an input");
    await refuses(pass.reader, "create_view", view(), NOT_FOR_YOU, "read only");
    check((await views()).length === 1, "nothing that was refused was saved");

    const changed = await works(pass.rep, "update_view", { view: made.view.id, name: "Hottest leads", tabs: [{ tab: made.view.tabs[0].id, filters: [{ field: "score", operator: "less_than", value: 50 }] }, { name: "All", records: "LEADS" }] });
    check(changed.view.name === "Hottest leads" && changed.view.tabs.map((tab: any) => tab.total).join() === "1,1,1,2", "a view is renamed, a tab's filter changed and a tab added");
    const after = (await views())[0].config;
    check(after.scope === "PRIVATE" && JSON.stringify(after.tabs.slice(1, 3)) === JSON.stringify(stored.config.tabs.slice(1, 3)) && after.tabs[0].sort.field === "score", "the rest of the view stays as it was");
    for (const who of ["colleague", "admin"] as const) await refuses(pass[who], "update_view", { view: made.view.id, name: "Mine now" }, NOT_THERE, `${who} can't change a view they can't open`);
    await refuses(pass.rep, "update_view", { view: randomUUID(), name: "Mine now" }, NOT_THERE, "a view that doesn't exist");
    await refuses(pass.rep, "update_view", { view: made.view.id, tabs: [{ tab: "nosuch", name: "X" }] }, NOT_THERE, "a tab that doesn't exist");
    const filters = { logic: "AND", conditions: [] };
    const saveAs = async (who: Person, more: Record<string, unknown>) => (await as(who, async () => createSavedViewForTenant(await getActingUserById(who.id) as any, { module: "LEADS", filters, tabs: [{ id: "t", name: "Tab", module: "LEADS", filters }], ...more } as any))) as any;
    const shared = await saveAs(admin, { name: "Everyone's", scope: "SHARED" });
    await refuses(pass.rep, "update_view", { view: shared.id, name: "Mine now" }, /only the view's owner or an admin/, "a shared view is changed by its owner");
    const foreign = await saveAs(stranger, { name: "Elsewhere", scope: "SHARED" });
    await refuses(pass.admin, "update_view", { view: foreign.id, name: "Mine now" }, NOT_THERE, "another workspace's view");
    check(/everyone it is shared with/i.test((await works(pass.admin, "update_view", { view: shared.id, name: "Everyone's leads" })).note), "it says who sees the change");
    for (const [status, stops] of [["RUNNING", true], ["SCHEDULED", true], ["PAUSED", true], ["DRAFT", false], ["COMPLETED", false]] as const) {
      const campaign = randomUUID();
      await q(`insert into "MarketingCampaign" (id, "tenantId", name, channel, status, "audienceType", "audienceConfig") values ($1, $2, 'On its way', 'WHATSAPP', $3, 'SAVED_VIEW', $4)`, [campaign, tenantId, status, JSON.stringify({ savedViewId: shared.id })]);
      const change = { view: shared.id, tabs: [{ tab: "t", filters: [{ field: "score", operator: "less_than", value: 50 }] }] };
      if (stops) await refuses(pass.admin, "update_view", change, /a campaign uses this view/, `${status}: an AI app can't move who a campaign reaches`);
      else await works(pass.admin, "update_view", change);
      check(/shared with/.test((await works(pass.admin, "update_view", { view: shared.id, name: "Everyone's leads" })).note), `${status}: a new name changes nobody's messages`);
      await q(`delete from "MarketingCampaign" where id = $1`, [campaign]);
    }
    const notesView = await saveAs(rep, { name: "Notes", module: "ACTIVITIES", tabs: [{ id: "t", name: "Tab", module: "ACTIVITIES", filters: { logic: "AND", conditions: [{ id: "1", field: "notes", operator: "contains", value: "a" }] } }] });
    await refuses(pass.rep, "open_view_tab", { view: notesView.id }, /held back/, "an older view can't be used to search held-back text");
    const panView = await saveAs(rep, { name: "PAN", tabs: [{ id: "t", name: "Tab", module: "LEADS", filters: { logic: "AND", conditions: [{ id: "1", field: "customFields.cf_pan", operator: "starts_with", value: "A" }] } }] });
    await refuses(pass.rep, "open_view_tab", { view: panView.id }, /hidden here/, "nor to spell out an identity number");

    // --- Email templates ---
    const rows = async (table: string) => (await q(`select row_to_json(t)::text as line from "${table}" t where "tenantId" = any($1) order by id`, [[tenantId, other]])).rows.map((row: any) => row.line).join("\n");
    const listed = await works(pass.admin, "list_email_templates", {});
    const fields = listed.mergeFields.map((entry: any) => entry.write);
    check(fields.includes("{{lead_name}}") && !fields.includes("{{lead_email}}") && !fields.includes("{{lead_phone}}"), "merge fields are listed, without hidden ones");
    const plain = await works(pass.admin, "save_email_template_draft", { name: "MBA quiet 1", subject: "Still thinking, {{lead_name}}?", text: "Hello {{lead_name}}, the MBA intake is open. {{owner_name}}", fallbacks: [{ field: "lead_name", text: "there" }] });
    check(plain.template.status === "Draft" && plain.template.purpose === "MARKETING" && plain.template.canChange === true && plain.template.mergeFields.find((entry: any) => entry.write === "{{lead_name}}").fallback === "there", "a template is saved as a draft");
    const html = '<p onclick="steal()">Hi {{lead_name}}</p><script>alert(1)</script><a href="javascript:alert(1)">x</a><p><a href="{{system.unsubscribe_url}}">Unsubscribe</a> {{system.postal_address}}</p>';
    const rich = await works(pass.admin, "save_email_template_draft", { name: "MBA quiet 2", subject: "Hello", text: "Hi {{lead_name}}", html });
    const kept = (await q(`select "htmlBody", "sanitizerVersion", "approvalStatus" from "CommunicationTemplate" where id = $1`, [rich.template.id])).rows[0];
    check(!/script|onclick|javascript/i.test(kept.htmlBody) && kept.sanitizerVersion && kept.approvalStatus === "DRAFT" && rich.removedFromHtml.length > 0, `the CRM's sanitiser cleaned the HTML and said so: ${kept.htmlBody}`);
    await refuses(pass.admin, "save_email_template_draft", { name: "Bad", subject: "Hi {{first_name}}", text: "{{lead_name}} {{budget_secret}}" }, /no merge field \{\{first_name\}\}, \{\{budget_secret\}\}/, "unknown merge fields are named");
    await refuses(pass.admin, "save_email_template_draft", { name: "Bad", subject: "Hi", text: "Hello {{ Lead Name }}" }, /isn't written properly/, "a broken merge field");
    await refuses(pass.admin, "save_email_template_draft", { name: "Bad", subject: "Hi", text: "Hello", html: "<p>Hello</p>" }, /unsubscribe link/, "marketing HTML without an unsubscribe link");
    await refuses(pass.admin, "save_email_template_draft", { name: "MBA quiet 1", subject: "Hi", text: "Hello" }, /already exists/, "a name that is taken");
    await refuses(pass.admin, "save_email_template_draft", { name: "Bad", subject: "Hi", text: "Hello", approvalStatus: "APPROVED" }, /unknown input/, "a status isn't an input");
    await refuses(pass.admin, "save_email_template_draft", { templateId: plain.template.id, name: "Other" }, /renamed in the CRM/, "a rename touches every version");
    const edited = await works(pass.admin, "save_email_template_draft", { templateId: plain.template.id, subject: "One more thing, {{lead_name}}" });
    check(edited.template.text === plain.template.text && edited.template.mergeFields.find((entry: any) => entry.write === "{{lead_name}}").fallback === "there" && edited.template.subject.startsWith("One more"), "changing the subject leaves the rest");

    // Everything that isn't an unused draft stays exactly as it is.
    const draft = async (name: string) => (await works(pass.admin, "save_email_template_draft", { name, subject: "Hi", text: "Hello" })).template.id as string;
    const fixed: Record<string, string> = {};
    for (const status of ["PENDING_APPROVAL", "APPROVED", "REJECTED"]) {
      fixed[status] = await draft(`Fixed ${status}`);
      await q(`update "CommunicationTemplate" set "approvalStatus" = $2, "approvedBy" = $3, "approvedAt" = now() where id = $1`, [fixed[status], status, admin.id]);
    }
    fixed.used = await draft("Fixed used");
    await q(`update "CommunicationTemplate" set "usedAt" = now() where id = $1`, [fixed.used]);
    fixed.sent = await draft("Fixed sent");
    await q(`insert into "CommunicationOutbox" (id, "tenantId", channel, recipient, subject, body, status, dispatcher, "templateId", "updatedAt") values ($1, $2, 'EMAIL', $3, 'Hi', 'Hello', 'SENT', 'LEGACY', $4, now())`, [randomUUID(), tenantId, EMAIL, fixed.sent]);
    fixed.archived = await draft("Fixed archived");
    await q(`update "CommunicationTemplate" set "isActive" = false where id = $1`, [fixed.archived]);
    const templatesBefore = await rows("CommunicationTemplate");
    for (const [what, templateId] of Object.entries(fixed)) await refuses(pass.admin, "save_email_template_draft", { templateId, subject: "Changed" }, /^Nothing was saved: this template/, `a template that is ${what}`);
    check((await rows("CommunicationTemplate")) === templatesBefore, "not one template row moved");
    const [foreignTemplate, whatsapp] = [randomUUID(), randomUUID()];
    await q(`insert into "CommunicationTemplate" (id, "tenantId", channel, name, subject, body, "updatedAt") values ($1, $2, 'EMAIL', 'Elsewhere', 'Zorb', 'Zorb', now()), ($3, $4, 'WHATSAPP', 'Chat', null, 'Hi', now())`, [foreignTemplate, other, whatsapp, tenantId]);
    for (const templateId of [foreignTemplate, whatsapp, randomUUID()]) {
      await refuses(pass.admin, "get_email_template", { templateId }, NOT_THERE, "a template that isn't theirs to open");
      await refuses(pass.admin, "save_email_template_draft", { templateId, subject: "Changed" }, NOT_THERE, "or to change");
      await refuses(pass.admin, "save_campaign_draft", { name: "X", templateId }, NOT_THERE, "or to use");
    }
    const approved = await works(pass.manager, "list_email_templates", {});
    check(approved.templates.length === 1 && approved.templates[0].id === fixed.APPROVED && !approved.mergeFields, "a campaign manager sees approved templates only");
    check((await works(pass.manager, "get_email_template", { templateId: fixed.APPROVED })).canChange === false, "and can read one");
    await refuses(pass.manager, "get_email_template", { templateId: plain.template.id }, NOT_THERE, "a draft reads as not there");

    // --- Campaigns ---
    const leadsView = await works(pass.manager, "create_view", { name: "Quiet MBA", tabs: [{ name: "Leads", records: "LEADS" }] });
    const mine = await works(pass.manager, "save_campaign_draft", { name: "MBA comeback", subject: "Still interested?", text: "The MBA intake is open.", audienceView: leadsView.view.id });
    check(mine.campaign.status === "Draft" && mine.campaign.audience.view.id === leadsView.view.id && mine.campaign.audience.recordsThisPersonSees === 0 && mine.campaign.stillToDo.some((item: string) => item.includes("sender")), `a campaign is saved as a draft: ${JSON.stringify(mine.campaign)}`);
    const withTemplate = await works(pass.admin, "save_campaign_draft", { name: "MBA 1", templateId: plain.template.id });
    check(withTemplate.campaign.template.id === plain.template.id && withTemplate.campaign.subject === "One more thing, {{lead_name}}" && withTemplate.campaign.stillToDo.includes("approval of its template"), "a campaign takes a draft template and says that it needs approval");
    check((await works(pass.manager, "get_campaign", { campaignId: withTemplate.campaign.id })).template.name === "A template this account can't open", "a draft template isn't named to someone who can't open it");
    for (const audienceView of [made.view.id, foreign.id, randomUUID()]) await refuses(pass.manager, "save_campaign_draft", { name: "X", audienceView }, NOT_THERE, "a view they can't open is no audience");
    await refuses(pass.manager, "save_campaign_draft", { name: "X", audienceView: leadsView.view.id, audienceRecords: "OPPORTUNITIES" }, /no tab of opportunities/, "nor a tab that isn't there");
    await refuses(pass.manager, "save_campaign_draft", { name: "X", subject: "Hi {{lead_name}}", text: "Hello" }, /only in a template/, "merge fields need a template");
    for (const extra of [{ scheduledAt: "2027-01-10T10:00:00Z" }, { status: "APPROVED" }, { action: "submit" }, { recurrence: {} }, { senderIdentityId: "x" }]) await refuses(pass.admin, "save_campaign_draft", { name: "X", ...extra }, /unknown input/, `${Object.keys(extra)[0]} isn't an input`);
    await works(pass.manager, "save_campaign_draft", { campaignId: mine.campaign.id, text: "The MBA intake closes soon." });
    // A view of the maker's own, seen by an admin who can't open it.
    check((await works(pass.admin, "get_campaign", { campaignId: mine.campaign.id })).audience.from === "A view this account can't open", "the audience's private view isn't named");

    const foreignCampaign = randomUUID(), older = randomUUID();
    await q(`insert into "MarketingCampaign" (id, "tenantId", name, channel, engine, status, "createdBy") values ($1, $2, 'Elsewhere', 'EMAIL', 'COMM_V1', 'DRAFT', $3), ($4, $5, 'Older', 'WHATSAPP', 'LEGACY', 'DRAFT', $6)`, [foreignCampaign, other, stranger.id, older, tenantId, admin.id]);
    for (const campaignId of [foreignCampaign, older, randomUUID()]) for (const [name, args] of [["get_campaign", {}], ["save_campaign_draft", { notes: "x" }]] as const) await refuses(pass.manager, name, { campaignId, ...args }, NOT_THERE, "a campaign that isn't theirs to open");
    await refuses(pass.admin, "save_campaign_draft", { campaignId: older, name: "Mine now" }, /Marketing page/, "an older message campaign is changed on its own page");
    check((await works(pass.manager, "list_campaigns", {})).total === 2 && (await works(pass.admin, "list_campaigns", {})).total === 3, "message campaigns are listed for admins only");

    // Through every later state: not one of them is changed, and above all not taken back to a draft.
    const nothingSent = async () => Object.fromEntries(await Promise.all(["MarketingCampaignVersion", "MarketingCampaignRun", "MarketingCampaignRecipient", "CommunicationOutbox"].map(async (table) => [table, (await q(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [tenantId])).rows[0].n])));
    const quiet = await nothingSent();
    check(quiet.MarketingCampaignVersion === 0 && quiet.MarketingCampaignRun === 0 && quiet.MarketingCampaignRecipient === 0 && quiet.CommunicationOutbox === 1, `the drafts sent and froze nothing: ${JSON.stringify(quiet)}`);
    check((await q(`select count(*)::int as n from "MarketingCampaign" where "tenantId" = $1 and (status <> 'DRAFT' or "scheduledAt" is not null or "submittedAt" is not null or "approvedAt" is not null)`, [tenantId])).rows[0].n === 0, "and all campaigns are drafts without a date");
    const managerUser = await getActingUserById(manager.id) as any;
    const lock = (await q(`select "lockVersion" from "MarketingCampaign" where id = $1`, [mine.campaign.id])).rows[0].lockVersion;
    const submitted = await as(manager, () => requestCampaignTransition(managerUser, mine.campaign.id, { action: "submit", expectedLockVersion: lock }));
    check(submitted.campaign.status === "APPROVED", "a person can submit in the CRM what the AI wrote, with its view as the audience");
    const states = ["APPROVED", "SCHEDULED", "PAUSED", "SCHEDULED", "RUNNING", "PAUSED", "RUNNING", "COMPLETED"];
    for (const [index, status] of states.entries()) {
      if (index) await q(`update "MarketingCampaign" set status = $2 where id = $1`, [mine.campaign.id, status]);
      const before = await rows("MarketingCampaign");
      for (const change of [{ name: "Mine now" }, { text: "Changed" }, { audienceView: leadsView.view.id }, { templateId: fixed.APPROVED }]) await refuses(pass.manager, "save_campaign_draft", { campaignId: mine.campaign.id, ...change }, /isn't a draft any more/, `a campaign that is ${status}`);
      check((await rows("MarketingCampaign")) === before, `${status}: the campaign didn't move`);
    }
    // The helper can't do it even by mistake: it doesn't have the functions.
    const source = readFileSync(new URL("../src/lib/server/mcp/drafts.ts", import.meta.url), "utf8") + readFileSync(new URL("../src/mcp/modules/drafts.ts", import.meta.url), "utf8");
    check(!/requestCampaignTransition|transitionCampaign|setTemplateApproval|submitTemplate|decideCampaign|renameTemplate|setTemplateArchived|cancelCampaign|SendIntent|testSend/i.test(source), "no function that submits, approves, sends or archives is used");
    check(draftsModule.tools.every((entry) => entry.level !== "sensitive" && /^(?:list|get)_|^save_\w+_draft$/.test(entry.name)), "only reading and saving drafts");

    // --- Clean-up ---
    const twin = await make.lead(rep, "Asha D", PHONE, null, { source: "Fair" });
    const merged = await make.lead(rep, "Asha gone", PHONE, null, { mergedIntoId: asha });
    const match = (tenant: string, ids: string[], rule: string, age: number) => q(`insert into "DedupeMatch" (id, "tenantId", "entityType", "recordIds", "matchedRuleType", status, "createdAt", "updatedAt") values ($1, $2, 'LEAD', $3, $4, 'PENDING', now() - make_interval(days => $5), now())`, [randomUUID(), tenant, ids, rule, age]);
    await match(tenantId, [asha, twin].sort(), "EXACT_PHONE", 1);
    await match(tenantId, [bina, merged].sort(), "FUZZY_NAME", 2);
    await match(other, [away, randomUUID()].sort(), "EXACT_EMAIL", 1);
    const scanned = async () => [await rows("DedupeMatch"), (await q(`select count(*)::int as n from "DedupeMatchRule" where "tenantId" = $1`, [tenantId])).rows[0].n].join();
    const beforeScan = await scanned();
    const found = await works(pass.admin, "list_likely_duplicates", {});
    check(found.total === 1 && found.duplicates[0].records.length === 2 && found.duplicates[0].reason === "Same contact details" && found.mergeHere.includes("/settings/data/duplicates?tab=review") && /found on \d{4}/.test(found.note), `one pair, with the link to merge it: ${JSON.stringify(found)}`);
    check(!/33344455|asha\.drafts|Zorb|gone/i.test(JSON.stringify(found)), "no number, address, merged record or other workspace in it");
    check((await works(pass.admin, "list_likely_duplicates", { records: "OPPORTUNITIES" })).total === 0, "opportunities too");
    check((await scanned()) === beforeScan, "looking wrote nothing and started no scan");

    const gaps = await works(pass.rep, "find_incomplete_leads", {});
    const count = (field: string) => gaps.missing.find((entry: any) => entry.field === field)?.leads;
    check(gaps.allLeads === 3 && count("source") === 1 && count("customFields.course") === 2 && !gaps.list, `counts are of this person's own leads: ${JSON.stringify(gaps)}`);
    check(["company", "phone", "email", "customFields.budget", "customFields.cf_9", "customFields.cf_pan"].every((field) => count(field) === undefined) && !/budget|PAN|mobile/i.test(JSON.stringify(gaps)), "hidden fields aren't named");
    const list = await works(pass.rep, "find_incomplete_leads", { fields: ["source", "customFields.course"] });
    check(list.list.total === 2 && list.list.leads.find((lead: any) => lead.id === bina).empty.join() === "Source,Course" && list.list.leads.find((lead: any) => lead.id === twin).empty.join() === "Course", `the leads with a gap, and which: ${JSON.stringify(list)}`);
    const words = new Set<string>();
    for (const field of ["customFields.budget", "company", "phone", "customFields.cf_9", "customFields.nosuchfield", "nosuchfield"]) words.add((await refuses(pass.rep, "find_incomplete_leads", { fields: [field] }, /can't be filtered/, field)).replace(field, "FIELD"));
    check(words.size === 1, "a hidden field reads like one that doesn't exist");

    const log = await rows("McpActivity");
    check(log.includes("save_campaign_draft") && !/MBA|Still thinking|lastActivityAt|33344455/.test(log), "the log holds no typed text");
    console.log(`mcp-drafts-cleanup-smoke: ${checks} checks passed`);
  } finally {
    const all = [make.tenants];
    const run = (sql: string) => q(sql, all).catch((error) => console.error(sql.slice(0, 80), error.message));
    await run(`update "MarketingCampaign" set "templateId" = null, "currentVersionId" = null, "approvedVersionId" = null where "tenantId" = any($1) and status = 'DRAFT'`);
    // Rows with links to each other: a few rounds, and only what is still there afterwards is reported.
    const tables = ["CommunicationOutbox", "MarketingCampaign", "DedupeMatch", "CustomFieldValue", "FieldDefinition", "CustomReportVersion", "CustomReport", "CommunicationConsentPurpose", "MessagingSettings", "UserSession"];
    await run(`update "Lead" set "mergedIntoId" = null where "tenantId" = any($1)`);
    for (let round = 0; round < 3; round++) for (const table of tables) await q(`delete from "${table}" where "tenantId" = any($1)`, all).catch((error) => { if (round === 2) console.error(table, error.message); });
    // A used template can't be deleted, by a rule of the database; here it goes with its temporary workspace.
    const client = new Client({ connectionString: createRequire(import.meta.url)("./db-utils.js").directDatabaseUrl() });
    await client.connect();
    try {
      await client.query("begin");
      await client.query(`alter table "CommunicationTemplate" disable trigger comm_template_version_guard`);
      await client.query(`delete from "CommunicationTemplate" where "tenantId" = any($1)`, all);
      await client.query(`alter table "CommunicationTemplate" enable always trigger comm_template_version_guard`);
      await client.query("commit");
    } catch (error) {
      await client.query("rollback");
      console.error("CommunicationTemplate", (error as Error).message);
    } finally {
      await client.end();
    }
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
