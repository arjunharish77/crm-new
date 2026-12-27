/**
 * Local-only real-database check of campaigns to opportunities (owner decision, 27 Dec 2026): an opportunity has
 * its student's name, phone and email as its own, so someone with Opportunities and no Leads sends an SMS, an email
 * and a WhatsApp campaign to a view's opportunities. One message for each student, people who said no left out with
 * the reason, blanks from that very opportunity, the lead's other fields kept closed in previews and results, and
 * campaigns to the same view's leads as they were. Meta is a stand-in; nothing leaves this computer.
 *
 * Run it on a DISPOSABLE cluster. A temporary workspace, removed afterwards.
 *   tsx scripts/opportunity-campaign-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { withTransaction } from "../src/lib/db/transaction";
import { CLOSED_OPPORTUNITY } from "../src/lib/closed-links";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { templateVariableValuesForRecord } from "../src/lib/server/comm-send-intent";
import { previewAudience } from "../src/lib/server/communication-audiences";
import {
  launchMarketingCampaignForTenant, previewMarketingCampaignAudienceForTenant, processDueCampaignLaunches, sendMarketingCampaignTestForTenant,
  updateMarketingCampaignStatusForTenant, upsertMarketingCampaignForTenant,
} from "../src/lib/server/marketing-communications";
import { createJourneyForTenant, enrollAudienceIntoJourney, transitionJourneyStatus } from "../src/lib/server/marketing-journeys";
import { listWhatsAppCampaignRecipients } from "../src/lib/server/marketing-whatsapp";
import { createMetaConnection, getWhatsAppSettings } from "../src/lib/server/whatsapp/connections";
import { sendDueMessages } from "../src/lib/server/whatsapp/messages";
import { setMetaHttpForTests } from "../src/lib/server/whatsapp/meta-client";
import { listTemplatesForAdmin, syncTemplates, updateTemplate } from "../src/lib/server/whatsapp/templates";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
// Built here, never written out as one value.
const TOKEN = "stand-in access token for the opportunity campaigns".replace(/ /g, "-");
const APP_SECRET = "stand-in app secret for the opportunity campaigns".replace(/ /g, "-");

// Children before parents, without a hand-kept list: pass over every workspace table until nothing is left.
async function removeWorkspaces(q: (sql: string, args?: unknown[]) => Promise<any[]>, ids: string[]) {
  const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name as string);
  for (let pass = 0; pass < 6; pass++) {
    for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [ids]).catch(() => undefined);
    if (await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).then(() => true, () => false)) return;
  }
  console.warn("cleanup: the temporary workspace was not fully removed");
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) {
    assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    // On GitHub Actions the default port is CI's own throwaway database (the "Database smoke tests" step).
    if (process.env.GITHUB_ACTIONS !== "true") assert.notEqual(new URL(url).port || "5432", "5432", "A disposable cluster on its own port is required");
  }
  const q = async (sql: string, args: unknown[] = []) => (await getPool().query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refused = async (run: () => Promise<unknown>, code: string, label: string) => {
    const error = await run().then(() => null, (caught) => caught);
    equal(error?.code ?? error?.message ?? "NO ERROR", code, label);
  };

  const tenantId = randomUUID();
  // Digits only, unique per run: two runs can go side by side on one database.
  const n = String(Date.now()).slice(-7) + String(process.pid % 1000).padStart(3, "0");
  const WABA = `48${n}`, PHONE_ID = `58${n}`;
  // Words nobody would write by chance, so finding one in an answer is a finding.
  const OWNER = "Olwenkeeper", COMPANY = `COMPANY${n}`;

  type Sent = { to?: string; template: any; biz_opaque_callback_data: string };
  const sent: Sent[] = [];
  let counter = 0;
  const reply = (status: number, body: unknown) => ({ status, ok: status < 400, text: JSON.stringify(body) });
  setMetaHttpForTests(async (url, init) => {
    const path = new URL(url).pathname.replace("/v26.0/", "");
    if (path.endsWith("/phone_numbers")) return reply(200, { data: [{ id: PHONE_ID, display_phone_number: "+91 80311 49060", verified_name: "Smoke School", quality_rating: "GREEN" }] });
    if (path.endsWith("/subscribed_apps")) return reply(200, { success: true });
    if (path.endsWith("/message_templates")) return reply(200, { data: [{ id: "1", name: "fee_note", language: "en", category: "MARKETING", status: "APPROVED", components: [{ type: "BODY", text: "Hi {{1}}, about {{2}}, priority {{3}}. Yours, {{4}} ({{5}})." }] }] });
    if (path.endsWith("/messages")) {
      const body = JSON.parse(init.body as string);
      sent.push(body);
      return reply(200, { messages: [{ id: `wamid.oc.${n}.${++counter}` }], contacts: [{ input: body.to }] });
    }
    throw new Error(`Unexpected call: ${path}`);
  });

  try {
    // ---- The workspace, its people, leads and opportunities ---------------------------------------------------
    await q(`insert into "Tenant" (id, name, status, "updatedAt") values ($1, 'Opportunity campaign smoke', 'ACTIVE', now())`, [tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
    const objects: Record<string, string> = {};
    for (const object of ["lead", "opportunity", "activity"]) {
      objects[object] = randomUUID();
      await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[object], tenantId, object]);
    }
    const enable = (key: string) => q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED')`, [randomUUID(), tenantId, key]);
    await enable("COMMUNICATIONS_WHATSAPP");
    const typeId = randomUUID(), stage = randomUUID();
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Admission', now())`, [typeId, tenantId, objects.opportunity]);
    await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "updatedAt") values ($1, $2, $3, 'Applied', 1, false, now())`, [stage, tenantId, typeId]);

    let order = 0;
    const person = async (name: string, permissions: Record<string, unknown>) => {
      const roleId = randomUUID(), id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `${name} role`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "createdAt", "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now() - make_interval(mins => $6), now())`,
        [id, tenantId, `oc.${id.slice(0, 8)}@example.com`, name, roleId, 100 - ++order]);
      return (await getCurrentUserById(id)) as any;
    };
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: user.id, roleId: user.roleId ?? null }, run);
    const deals = { leads: "none", opportunities: "write", views: "read" };
    const admin = await person("Workspace Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const seller = await person("Sales One", { recordAccess: "OWN", modules: deals, emailCampaignsManage: true });
    // The same, and may switch journeys on.
    const planner = await person("Journey Planner", { recordAccess: "ALL", modules: { ...deals, journeys: "full" } });
    // Sees every opportunity, but no student's name, phone or email, and no opportunity's title.
    const masked = await person("Sales Two", { recordAccess: "ALL", modules: deals, fieldPermissions: { leads: { name: "hidden", phone: "hidden", email: "hidden" }, opportunities: { title: "hidden" } } });
    const keeper = await person(`${OWNER} Person`, { recordAccess: "OWN", modules: { leads: "write", opportunities: "none", views: "read" }, emailCampaignsManage: true });

    let national = 6500000000 + ((process.pid % 4999) * 100_000) + (Date.now() % 90_000);
    type Student = { id: string; phone: string | null; email: string | null };
    const lead = async (name: string, more: { sameAs?: Student; none?: boolean; no?: boolean } = {}): Promise<Student> => {
      const id = randomUUID();
      const phone = more.none ? null : more.sameAs?.phone ?? `+91${++national}`, email = more.none ? null : more.sameAs?.email ?? `student.${national}@example.com`;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", email, company, "ownerId", "doNotWhatsapp", "doNotSms", "doNotEmail", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11, $11, now())`,
        [id, tenantId, objects.lead, name, phone, phone ? "91" : null, phone?.slice(3) ?? null, email, COMPANY, keeper.id, more.no === true]);
      return { id, phone, email };
    };
    // Campaigns read the audience in id order, so the ids are in the order of this list.
    let made = 0;
    const opportunity = async (student: Student, title: string, ownerId: string, more: { priority?: string | null; minutesAgo?: number } = {}) => {
      const id = `${String(++made).padStart(8, "0")}-0000-4000-8000-${randomUUID().slice(-12)}`;
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, priority, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now() - make_interval(mins => $10))`,
        [id, tenantId, objects.opportunity, student.id, typeId, stage, title, more.priority === undefined ? "HIGH" : more.priority, ownerId, more.minutesAgo ?? 60]);
      return id;
    };
    const asha = await lead("Asha Quill"), bala = await lead("Bala Quill"), twin = await lead("Tara Quill", { sameAs: bala });
    const dina = await lead("Dina Quill", { no: true }), nita = await lead("Nita Quill", { none: true }), chitra = await lead("Chitra Quill"), dev = await lead("Dev Quill"), omar = await lead("Omar Quill");
    const mba = await opportunity(asha, "MBA course", seller.id);
    // The student's other opportunity, changed last: a message about the MBA must not read this one.
    const hostel = await opportunity(asha, "Hostel course", seller.id, { minutesAgo: 0, priority: "LOW" });
    const bba = await opportunity(bala, "BBA course", seller.id), twins = await opportunity(twin, "BCom course", seller.id);
    const optedOut = await opportunity(dina, "Law course", seller.id), noContact = await opportunity(nita, "Art course", seller.id);
    const noPriority = await opportunity(chitra, "Music course", seller.id, { priority: null });
    const colleagues = await opportunity(omar, "Drama course", admin.id);
    const design = await opportunity(dev, "Design course", seller.id), outside = await opportunity(dev, "Something else", seller.id);

    const view = async (field: string | null) => {
      const id = randomUUID();
      await q(`insert into "CustomReport" (id, "tenantId", name, module, config, "chartType", "isPublic", "createdBy", "updatedAt") values ($1, $2, 'Courses', 'LEADS', $3, 'SAVED_VIEW', true, $4, now())`,
        [id, tenantId, { scope: "TENANT_DEFAULT", tabs: [{ id: "l", name: "Leads", module: "LEADS", filters: { logic: "AND", conditions: [{ field: "name", operator: "contains", value: "Quill" }] } }, { id: "o", name: "Opportunities", module: "OPPORTUNITIES", filters: { logic: "AND", conditions: field ? [{ field, operator: "contains", value: "course" }] : [] } }] }, admin.id]);
      return id;
    };
    const savedViewId = await view("title");
    const audience = { audienceType: "SAVED_VIEW" as const, audienceConfig: { savedViewId, module: "OPPORTUNITIES" }, quietHours: { enabled: false } };
    const save = (user: any, input: Record<string, unknown>) => as(user, () => upsertMarketingCampaignForTenant(user, { ...audience, ...input } as any)) as Promise<any>;
    const preview = (user: any, campaign: any) => as(user, () => previewMarketingCampaignAudienceForTenant(user, campaign)) as Promise<any>;
    const status = (user: any, id: string, to: any) => as(user, () => updateMarketingCampaignStatusForTenant(user, id, to)) as Promise<any>;
    const launch = async (user: any, id: string) => { await status(user, id, "APPROVED"); return (await as(user, () => launchMarketingCampaignForTenant(user, id))) as any; };
    const words = (value: unknown) => JSON.stringify(value);

    // ---- An SMS campaign and one of the older email campaigns --------------------------------------------------------
    const smsDraft = { name: "Course SMS", channel: "SMS", body: "Hi {{name}}, about {{opportunity.title}} ({{opportunity.priority}})." };
    const smsPreview = await preview(seller, { ...audience, ...smsDraft });
    equal([smsPreview.records, smsPreview.count], ["OPPORTUNITIES", 8], "the count follows the opportunities this person can see: their own eight in the view");
    equal(smsPreview.sample.map((item: any) => item.record)[0], { name: "Asha Quill", title: "MBA course" }, "the student's name and the opportunity's title, though the lead is closed to them");
    ok(!words(smsPreview).includes(COMPANY) && !words(smsPreview).includes(OWNER), "and nothing else of the lead");
    equal((await preview(masked, { ...audience, ...smsDraft })).count, 0, "a filter on a title hidden from someone finds nothing for them, as in the list");
    const everything = { audienceConfig: { savedViewId: await view(null), module: "OPPORTUNITIES" } };
    const maskedPreview = await preview(masked, { ...audience, ...smsDraft, ...everything });
    equal([maskedPreview.count, maskedPreview.sample[0].record], [10, { name: "Name hidden", title: "Title hidden" }], "fields hidden from someone stay hidden");
    ok(!/Quill|course|\+91\d{10}/.test(words(maskedPreview.sample)), "no name, title or number of theirs is anywhere in the sample");
    await refused(() => preview(keeper, { ...audience, ...smsDraft }), "AUDIENCE_OPPORTUNITIES_NOT_OPEN", "someone without Opportunities can't choose them");
    await refused(() => save(keeper, smsDraft), "AUDIENCE_OPPORTUNITIES_NOT_OPEN", "nor save a campaign to them");
    const badView = await view("noSuchField");
    await refused(() => preview(seller, { ...audience, ...smsDraft, audienceConfig: { savedViewId: badView, module: "OPPORTUNITIES" } }), "AUDIENCE_FILTER_UNSUPPORTED", "a filter the server can't apply stops the send instead of reaching everyone");

    const outboxOf = async (id: string) => (await q(`select o."entityType", o."entityId", o.recipient, o.body, o.status, (select e."providerPayload" ->> 'reason' from "CommunicationDeliveryEvent" e where e."outboxId" = o.id limit 1) as reason from "CommunicationOutbox" o where o."tenantId" = $1 and o."sourceId" = $2 order by o."entityId"`, [tenantId, id]));
    const sms = await save(seller, smsDraft);
    await launch(seller, sms.id);
    const texts = await outboxOf(sms.id);
    equal(texts.map((row) => [row.entityType, row.entityId, row.recipient, row.status === "SUPPRESSED"]), [
      ["OPPORTUNITY", mba, asha.phone, false], ["OPPORTUNITY", bba, bala.phone, false], ["OPPORTUNITY", optedOut, dina.phone, true], ["OPPORTUNITY", noPriority, chitra.phone, false], ["OPPORTUNITY", design, dev.phone, false],
    ], "one SMS for each student: not for a second opportunity, a shared number, no number, or a colleague's opportunity");
    equal([texts[0].body, texts[1].body], ["Hi Asha Quill, about MBA course (HIGH).", "Hi Bala Quill, about BBA course (HIGH)."], "with the values of that very opportunity");
    equal(texts[2].reason, "DO_NOT_SMS", "a student marked Do not SMS is left out, with the reason");

    const oldEmail = await save(seller, { name: "Course email", channel: "EMAIL", subject: "{{opportunity.title}}", body: "Dear {{name}}, thank you." });
    await launch(seller, oldEmail.id);
    equal((await outboxOf(oldEmail.id)).map((row) => [row.entityId, row.recipient, row.status === "SUPPRESSED"]), [[mba, asha.email, false], [bba, bala.email, false], [optedOut, dina.email, true], [noPriority, chitra.email, false], [design, dev.email, false]], "the older email campaign reaches the same students by email");

    // ---- The new email campaigns --------------------------------------------------------------------------------------
    for (const key of ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_CAMPAIGNS"]) await enable(key);
    const source = { type: "SAVED_VIEW", savedViewId, module: "OPPORTUNITIES" };
    const email = await as(seller, () => previewAudience(seller, { source }));
    const reasons = Object.fromEntries(Object.entries(email.sample.byReason).filter(([, count]) => count > 0));
    equal([email.module, email.totalRecords, email.sample.eligible], ["OPPORTUNITY", 8, 4], `a new email campaign: four students get it (${words(reasons)})`);
    equal(Object.values(reasons).reduce((sum, count) => sum + count, 0), 4, "two duplicates, one without an address and one opted out are left out");
    const eligibleIds = email.samples.filter((item) => item.eligible).map((item) => item.entityId);
    ok(eligibleIds.length > 0 && eligibleIds.every((id) => [mba, hostel, bba, twins, noPriority, design].includes(id)) && !words(email.samples).includes("student."), "with the address masked in the sample");
    const variables = ["lead_name", "lead_email", "lead_phone", "lead_company", "opp_title"].map((fieldId) => ({ key: fieldId, label: fieldId, source: fieldId.startsWith("lead") ? "lead" : "opportunity", fieldId, required: false }));
    const valuesFor = (user: any) => as(user, () => withTransaction({ id: user.id, tenantId }, (tx) => templateVariableValuesForRecord(tx, tenantId, { entityType: "OPPORTUNITY", entityId: mba }, { kind: "USER", user }, variables as any))) as Promise<any>;
    const mine = await valuesFor(seller), theirs = await valuesFor(admin);
    equal(["lead_name", "lead_email", "lead_phone", "lead_company", "opp_title"].map((key) => mine[key].value ?? mine[key].state), ["Asha Quill", asha.email, asha.phone, "hidden", "MBA course"], "a template shown to them has the name, email and phone, and keeps the lead's company closed");
    equal(theirs.lead_company.value, COMPANY, "someone who can open the lead sees all of it");

    // ---- A WhatsApp campaign through the workspace's own account ------------------------------------------------------------
    const connection = await as(admin, () => createMetaConnection(admin, { name: "Main account", accountId: WABA, accessToken: TOKEN, appSecret: APP_SECRET }));
    const [number] = ((await as(admin, () => getWhatsAppSettings(admin))) as any).connections[0].numbers as any[];
    await as(admin, () => syncTemplates(admin, connection.id));
    const [template] = await as(admin, () => listTemplatesForAdmin(admin));
    const from = (sourceKey: string) => ({ source: sourceKey, editable: false });
    const blanks = { "body.1": from("lead.firstName"), "body.2": from("opportunity.title"), "body.3": from("opportunity.priority"), "body.4": from("owner.name"), "body.5": from("lead.company") };
    await as(admin, () => updateTemplate(admin, template.id, { variables: blanks } as any));
    const waDraft = { name: "Course WhatsApp", channel: "WHATSAPP", fallbackConfig: { whatsapp: { numberId: number.id, templateId: template.id } }, throttlePerMinute: 1 };
    const wa = await save(seller, waDraft);
    const check = (await preview(seller, wa)).whatsapp;
    equal([check.records, check.check.total, check.check.willGet, Object.fromEntries(check.check.leftOut.map((item: any) => [item.reason, item.count]))],
      ["OPPORTUNITIES", 8, 3, { SAME_STUDENT: 1, SAME_NUMBER: 1, DO_NOT_WHATSAPP: 1, NO_PHONE: 1, EMPTY_BLANK: 1 }], "the check before launch: three get it, five are left out, each with its reason");
    equal([check.preview.leadName, check.preview.title, check.preview.hiddenPart, check.preview.wouldGet], ["Asha Quill", "MBA course", true, true], "the preview says whose message it is");
    ok(/^Hi Asha, about MBA course, priority /.test(check.preview.text.body) && !words(check).includes(COMPANY) && !words(check).includes(OWNER), `filled from that opportunity, with the lead's owner and company as placeholders: ${check.preview.text.body}`);
    const adminCheck = (await preview(admin, wa)).whatsapp;
    ok(adminCheck.preview.text.body.includes(OWNER) && adminCheck.preview.text.body.includes(COMPANY) && !adminCheck.preview.hiddenPart, "someone who can open the lead sees the whole message");
    const maskedCheck = (await preview(masked, { ...wa, ...everything })).whatsapp;
    ok(maskedCheck.preview && !/Quill|Asha|MBA|[0-9]{10}/.test(words(maskedCheck.preview)), "hidden names, numbers and titles stay hidden in the preview");

    const test = (user: any, id: string, about: { lead?: string; opportunity?: string }) => as(user, () => sendMarketingCampaignTestForTenant(user, id, "", about.lead ?? null, null, about.opportunity ?? null)) as Promise<any>;
    await test(seller, wa.id, { opportunity: design });
    equal([sent.length, sent[0].to, sent[0].template.components[0].parameters.map((item: any) => item.text).slice(0, 2)], [1, dev.phone, ["Dev", "Design course"]], "a test to one of their opportunities goes to its student with that opportunity's values");
    await refused(() => test(seller, wa.id, { opportunity: colleagues }), "WHATSAPP_CAMPAIGN_TEST_LEAD", "not to an opportunity they can't open");
    await refused(() => test(seller, wa.id, { lead: dev.id }), "WHATSAPP_CAMPAIGN_TEST_LEAD", "nor to a lead");
    await refused(() => test(seller, wa.id, { opportunity: optedOut }), "WHATSAPP_CAMPAIGN_TEST_DO_NOT_WHATSAPP", "nor to a student who said no");
    await refused(() => test(seller, wa.id, { opportunity: noPriority }), "WHATSAPP_CAMPAIGN_TEST_EMPTY_BLANK", "nor with an empty blank");
    equal(sent.length, 1, "none of the refusals sent anything");

    const messagesOf = (id: string) => q(`select m.status, m."nextAttemptAt" as due, m."templateSnapshot" ->> 'opportunityId' as "opportunityId", m.body, c."leadId", c."contactPhone" as phone from "WhatsAppMessage" m join "WhatsAppConversation" c on c.id = m."conversationId" where m."tenantId" = $1 and m."templateSnapshot" -> 'campaign' ->> 'id' = $2 order by m."createdAt", m.id`, [tenantId, id]);
    /** The worker's minute, with every lease free and what was queued due. */
    const minute = async () => {
      await q(`update "MarketingCampaign" set "launchState" = "launchState" || '{"leaseUntil": null}'::jsonb where "tenantId" = $1 and "launchState" is not null`, [tenantId]);
      await processDueCampaignLaunches(50, 30_000);
      await q(`update "WhatsAppMessage" set "nextAttemptAt" = now() - interval '1 minute' where "tenantId" = $1 and status = 'QUEUED' and "nextAttemptAt" is not null`, [tenantId]);
      await sendDueMessages();
    };
    await launch(seller, wa.id);
    equal((await messagesOf(wa.id)).map((row) => row.opportunityId), [mba], "one a minute: the first opportunity's message is queued");
    await status(seller, wa.id, "PAUSED");
    await minute();
    equal([(await messagesOf(wa.id)).map((row) => [row.status, row.due]), sent.length], [[["QUEUED", null]], 1], "paused: it is held and no other is queued");
    // Asha's phone changes while the campaign runs: her second opportunity still isn't another message.
    await q(`update "Lead" set phone = $2, "phoneNational" = $3 where id = $1`, [asha.id, `+91${++national}`, String(national)]);
    await status(seller, wa.id, "RUNNING");
    for (let i = 0; i < 8; i++) await minute();
    const chats = await messagesOf(wa.id);
    equal(chats.map((row) => [row.status, row.opportunityId, row.leadId]), [["ACCEPTED", mba, asha.id], ["ACCEPTED", bba, bala.id], ["ACCEPTED", design, dev.id]], "resumed: three messages in all, each in the student's own chat, about that opportunity");
    ok(chats[0].body.includes("Hi Asha, about MBA course") && chats[0].body.includes(OWNER) && chats[0].body.includes(COMPANY), "the student gets the real values, the lead's owner too");

    const recipients = async (user: any) => (await as(user, () => listWhatsAppCampaignRecipients(user, wa.id, { filter: "ALL", page: 1, pageSize: 50 }))) as any;
    const byId = async (user: any) => new Map((await recipients(user)).recipients.map((row: any) => [row.title, row])) as Map<string, any>;
    const mineRows = await byId(seller), row = mineRows.get("MBA course");
    equal([mineRows.size, row.name, row.opportunityId, row.leadId, !!row.phone], [8, "Asha Quill", mba, null, true], "the recipients list: the student's name and phone, linked to the opportunity and not to the lead");
    equal(mineRows.get("Hostel course").note, "Another opportunity of the same lead gets it", "the second opportunity says why it was left out");
    const maskedRows = await recipients(masked), closedRows = await recipients(keeper);
    ok(maskedRows.recipients.every((item: any) => item.name === "Name hidden" && item.title === "Title hidden" && item.phone === null), "hidden fields are hidden in the results");
    ok(closedRows.recipients.length === 8 && closedRows.recipients.every((item: any) => item.name === CLOSED_OPPORTUNITY && !item.phone && !item.title && !item.opportunityId), "someone who can't open the opportunities sees neither names nor links");
    ok(!words(await recipients(seller)).includes(COMPANY) && !words([maskedRows, closedRows]).includes("Quill"), "nothing of a closed record is in any of the answers");

    // ---- A journey on the same opportunities, switched on by someone without Leads ---------------------------------------------
    const step = (id: string, data: Record<string, unknown>) => ({ id, data });
    const journey = await as(planner, () => createJourneyForTenant(planner, { name: "Course journey", targetModule: "OPPORTUNITY", audienceType: "SAVED_VIEW", audienceConfig: { savedViewId } })) as any;
    await q(`update "AutomationV2" set workflow = $2 where id = $1`, [journey.automationId, { config: { currentValues: true }, edges: [{ source: "trigger", target: "text" }, { source: "text", target: "chat" }], nodes: [
      step("trigger", { type: "trigger" }),
      step("text", { type: "send_email", label: "Text", channel: "SMS", message: "journey {{lead.name}}" }),
      step("chat", { type: "send_whatsapp_template", label: "Chat", templateId: template.id, numberId: number.id, variables: blanks, anyTime: true }),
    ] }]);
    for (const to of ["APPROVED", "ACTIVE"] as const) await as(planner, () => transitionJourneyStatus(planner, journey.id, to));
    equal((await as(planner, () => enrollAudienceIntoJourney(planner, journey.id))).enrolled, 9, "the journey takes the view's opportunities, all nine this person can see");
    const steps = await q(`select "entityId", recipient, body from "CommunicationOutbox" where "tenantId" = $1 and body like 'journey %' order by "entityId"`, [tenantId]);
    ok(steps.some((item) => item.entityId === colleagues && item.recipient === omar.phone && item.body === "journey Omar Quill"), "its SMS step reads the student's phone and name without the lead being open");
    const chatSteps = await q(`select m."templateSnapshot" ->> 'opportunityId' as "opportunityId", m.body from "WhatsAppMessage" m where m."tenantId" = $1 and m.source = 'AUTOMATION' and m."templateSnapshot" -> 'campaign' is null`, [tenantId]);
    ok(chatSteps.some((item) => item.opportunityId === hostel && item.body.includes("Hi Asha, about Hostel course")), "and so does its WhatsApp step, with that opportunity's values");

    // ---- Limits, and campaigns to the same view's leads --------------------------------------------------------------------
    await q(`insert into "MarketingFatigueSettings" ("tenantId", "dailyCapPerContact", "channelCaps", "exclusionWindows") values ($1, 1, '{}', '[]')`, [tenantId]);
    const limited = (await preview(seller, wa)).whatsapp.check;
    equal([limited.willGet, limited.leftOut.some((item: any) => item.reason === "FREQUENCY_LIMIT")], [0, true], "the daily limit counts what was sent about a student's opportunities");
    const again = await save(seller, { ...smsDraft, name: "Course SMS again" });
    await launch(seller, again.id);
    equal((await outboxOf(again.id)).find((item) => item.entityId === design)?.reason, "DAILY_CAP", "for SMS too");
    await q(`delete from "MarketingFatigueSettings" where "tenantId" = $1`, [tenantId]);

    const leadAudience = { audienceConfig: { savedViewId } };
    const leadPreview = await preview(admin, { ...audience, ...smsDraft, ...leadAudience });
    equal([leadPreview.records, leadPreview.count, leadPreview.sample[0].entityType], ["LEADS", 8, "LEAD"], "a campaign that doesn't say goes to the view's leads, as before");
    const toLeads = await save(admin, { ...smsDraft, ...leadAudience, name: "Lead SMS", body: "Hi {{name}}." });
    await launch(admin, toLeads.id);
    const leadRows = await outboxOf(toLeads.id);
    equal([leadRows.length, leadRows.every((item) => item.entityType === "LEAD"), leadRows.filter((item) => item.recipient === bala.phone).length], [7, true, 2], "one row for each lead with a number, two who share one included, as before");
    ok(!texts.some((item) => [colleagues, noContact, outside].includes(item.entityId)), "nobody outside the audience got anything");

    console.log(`Opportunity campaign smoke: ${checks} checks passed.`);
  } finally {
    setMetaHttpForTests(null);
    await removeWorkspaces(q, [tenantId]);
    await closePool();
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
