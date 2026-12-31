/**
 * Local-only real-database check of the WhatsApp reports, message log and connection log (owner decision
 * W17, 25 Dec 2026). The expected figures are written out by hand below, next to the messages they count:
 *   - messages of every kind and status over several days, three of our numbers on two accounts, two
 *     templates, two campaigns, an automation, six people in two teams, a chat that isn't a lead;
 *   - every report's figures for an admin, a manager with a team, a counsellor, a manager by reporting
 *     line, and what a partner login and another workspace get; the filters; a day boundary in the
 *     workspace's time zone (23:59:30 and 00:00:30 IST are the same UTC day); "replied" at the edge of 7 days;
 *   - (26 Dec 2026) in a workspace with working hours, on fixed days: reply times by the clock and in working
 *     hours (a wait across a night, a weekend, a public holiday, midnight, a team in another time zone, a team
 *     and a workspace without hours), template rates of sent and of the step before, opt-outs once a day a lead;
 *   - the log: who sees which messages (own, shared, team, reporting line, everything, partner, another
 *     workspace), every filter, search, a hidden phone number, the opened message, the file and its approval;
 *   - the connection log: Meta's events without their content, and each health change as an audit line;
 *     an event that arrives through the real receiver keeps its kind after its body is cleared (26 Dec 2026),
 *     the log can be narrowed by kind, and an event from before the kind was kept is worded as before;
 *   - a workspace with hundreds of thousands of messages: paging without repeats or gaps, and every
 *     request under 5 seconds.
 * Temporary workspaces, removed afterwards. Run on a DISPOSABLE cluster, once as is and once with
 * ENFORCE_TENANT_RLS=true and a restricted TENANT_DATABASE_URL.
 *   tsx scripts/whatsapp-reports-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closePool, getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { tableExportRequest } from "../src/lib/table-export-keys";
import { createExportRequestForUser, sensitiveColumnsForExport } from "../src/lib/server/exports";
import { reportExportSheets } from "../src/lib/server/report-export";
import { fetchTableExport, tableExportDenial } from "../src/lib/server/table-exports";
import { inTenant } from "../src/lib/server/whatsapp/access";
import { connectionLog, HEALTH_AUDIT_ACTION } from "../src/lib/server/whatsapp/connection-log";
import { processWebhookEvents, receiveWebhook } from "../src/lib/server/whatsapp/inbound";
import { sealSecretJson } from "../src/lib/server/secret-encryption";
import { credentialRef } from "../src/lib/server/secret-locations";
import { setHealth } from "../src/lib/server/whatsapp/connections";
import { inboxCounts } from "../src/lib/server/whatsapp/inbox";
import { syncWaitingForWorkspace } from "../src/lib/server/whatsapp/waiting";
import { getMessageLogEntry, listMessageLog, messageLogOptions } from "../src/lib/server/whatsapp/message-log";
import { parseWhatsAppFilters } from "../src/lib/server/whatsapp/report-scope";
import { getWhatsAppReportForTenant } from "../src/lib/server/whatsapp/reports";
import { presentReport } from "../src/lib/report-presentation";
import { WHATSAPP_REPORT_KEYS, type LogPage, type WhatsAppReportKey } from "../src/lib/whatsapp/reports";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const VOLUME = Number(process.env.WHATSAPP_REPORTS_VOLUME ?? 20000); // chats; twelve messages each
const ZONE = "Asia/Kolkata";

async function removeWorkspaces(q: (sql: string, args?: unknown[]) => Promise<any[]>, ids: string[]) {
  const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name);
  for (let pass = 0; pass < 6; pass++) {
    for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [ids]).catch(() => undefined);
    if (await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).then(() => true, () => false)) return;
  }
  console.warn("cleanup: the temporary workspaces were not fully removed");
}

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) {
    assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    if (process.env.GITHUB_ACTIONS !== "true") assert.notEqual(new URL(url).port || "5432", "5432", "A disposable cluster on its own port is required");
  }
  const q = async (sql: string, args: unknown[] = []) => (await getPool().query(sql, args)).rows as any[];
  const { Pool } = require("pg");
  const bulkPool = new Pool({ connectionString: d.directDatabaseUrl(), max: 1 });
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const near = (actual: unknown, expected: number, label: string) => { assert.ok(Math.abs(Number(actual) - expected) < 0.001, `${label}: ${actual} is not ${expected}`); checks++; };
  const refused = async (run: () => Promise<unknown>, code: string, label: string) => {
    const error = await run().then(() => null, (caught) => caught);
    equal(error?.code ?? error?.message ?? "NO ERROR", code, label);
  };

  const tenantId = randomUUID(), otherTenantId = randomUUID(), offTenantId = randomUUID(), volumeTenantId = randomUUID(), hoursTenantId = randomUUID();
  const tenants = [tenantId, otherTenantId, offTenantId, volumeTenantId, hoursTenantId];
  const NAMES = ["Reports smoke", "Reports smoke other", "Reports smoke off", "Reports smoke volume", "Reports smoke hours"];
  const sweep = async (sql: string, args: unknown[] = []) => (await bulkPool.query(sql, args)).rows as any[];
  // A run that was stopped from outside (a time limit) left its workspaces behind: an hour later they are nobody's.
  // (WHATSAPP_REPORTS_SWEEP_MINUTES=0 removes them at once; never set it while another run is going.)
  const stale = (await sweep(`select id from "Tenant" where name = any($1::text[]) and "createdAt" < now() - make_interval(mins => $2::int)`, [NAMES, Number(process.env.WHATSAPP_REPORTS_SWEEP_MINUTES ?? 60)])).map((row) => row.id as string);
  if (stale.length) await removeWorkspaces(sweep, stale);
  // Stopped by a time limit: still remove what this run made.
  let ending = false;
  const end = async (code: number) => {
    if (ending) return;
    ending = true;
    await removeWorkspaces(sweep, tenants).catch(() => undefined);
    process.exit(code);
  };
  for (const signal of ["SIGALRM", "SIGTERM", "SIGINT"] as const) process.on(signal, () => { console.error(`stopped by ${signal}: removing the temporary workspaces`); void end(1); });
  const startedAt = performance.now();
  const lap = (label: string) => console.log(`${label}: done at ${((performance.now() - startedAt) / 1000).toFixed(1)} s`);
  const n = String(Date.now()).slice(-7) + String(process.pid % 1000).padStart(3, "0");
  // Days of the workspace's calendar: D[0] is today there, D[3] three days ago.
  const dayOf = (daysAgo: number) => new Intl.DateTimeFormat("en-CA", { timeZone: ZONE }).format(new Date(Date.now() - daysAgo * 86_400_000));
  const D = Array.from({ length: 12 }, (_, index) => dayOf(index));

  try {
    // ---- Workspaces, accounts, numbers, people ------------------------------------------------------------
    const objects: Record<string, string> = {};
    const accounts: Record<string, string[]> = {}, numbers: Record<string, string[]> = {};
    for (const [id, name] of tenants.map((id, index) => [id, NAMES[index]])) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, name]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { generalSettings: { timezone: ZONE, defaultPhoneCountry: "IN" } }]);
      for (const object of ["lead", "opportunity", "activity"]) {
        const objectId = randomUUID();
        if (object === "lead") objects[id] = objectId;
        await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objectId, id, object]);
      }
      // WhatsApp is on everywhere but in the "off" workspace.
      if (id !== offTenantId) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COMMUNICATIONS_WHATSAPP', 'ENABLED')`, [randomUUID(), id]);
      // Two accounts: the first with two of our numbers, the second with one. No secrets: nothing is sent.
      accounts[id] = [randomUUID(), randomUUID()];
      numbers[id] = [randomUUID(), randomUUID(), randomUUID()];
      for (const [index, connectionId] of accounts[id].entries()) await q(`insert into public."WhatsAppConnection" (id, "tenantId", provider, name, "accountId") values ($1, $2, 'META', $3, $4)`, [connectionId, id, index ? "Second account" : "Main account", `acct-${n}-${connectionId.slice(0, 8)}`]);
      for (const [index, numberId] of numbers[id].entries()) {
        await q(`insert into public."WhatsAppNumber" (id, "tenantId", "connectionId", "externalId", "displayPhone", "verifiedName", "isDefault") values ($1, $2, $3, $4, $5, $6, $7)`,
          [numberId, id, accounts[id][index === 2 ? 1 : 0], `num-${n}-${numberId.slice(0, 8)}`, `+91 80311 2805${index}`, `Smoke School ${index + 1}`, index === 0]);
      }
    }
    const [C1, C2] = accounts[tenantId];
    const [N1, N2, N3] = numbers[tenantId];
    const team = async (tenant: string, name: string) => { const id = randomUUID(); await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, $3)`, [id, tenant, name]); return id; };
    const teamA = await team(tenantId, "Admissions"), teamB = await team(tenantId, "Renewals");
    const role = async (tenant: string, name: string, permissions: Record<string, unknown>) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, name, permissions]);
      return { id, permissions };
    };
    let order = 0;
    const person = async (tenant: string, name: string, of: { id: string; permissions: any }, more: { admin?: boolean; teamId?: string; managerId?: string } = {}) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "teamId", "managerId", "createdAt", "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', $6, $7, now() - make_interval(mins => $8), now())`,
        [id, tenant, `wareports.${id.slice(0, 8)}@smoke.invalid`, name, of.id, more.teamId ?? null, more.managerId ?? null, 100 - ++order]);
      return { id, name, tenantId: tenant, teamId: more.teamId ?? null, isTenantAdmin: more.admin === true, isPlatformAdmin: false, role: { permissions: of.permissions } } as any;
    };
    const modules = { leads: "write", reports: "read" };
    const adminRole = await role(tenantId, "Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const managerRole = await role(tenantId, "Manager", { recordAccess: "TEAM", modules });
    const agentRole = await role(tenantId, "Agent", { recordAccess: "OWN", modules });
    const maskedRole = await role(tenantId, "Masked", { recordAccess: "OWN", modules, fieldPermissions: { leads: { phone: "hidden" } } });
    const noLeadsRole = await role(tenantId, "No leads", { recordAccess: "ALL", modules: { leads: "none", opportunities: "none", reports: "read" } });
    const partnerRole = await role(tenantId, "Partner", { isPartnerRole: true, recordAccess: "OWN", modules: { leads: "write" } });
    const asha = await person(tenantId, "Asha Admin", adminRole, { admin: true });
    const meera = await person(tenantId, "Meera Manager", managerRole, { teamId: teamA });
    const nikhil = await person(tenantId, "Nikhil Owner", agentRole, { teamId: teamA });
    const ravi = await person(tenantId, "Ravi Other", agentRole, { teamId: teamA });
    const hari = await person(tenantId, "Hari Head", agentRole);
    const bina = await person(tenantId, "Bina Reports", agentRole, { teamId: teamB, managerId: hari.id });
    const mina = await person(tenantId, "Mina Masked", maskedRole, { teamId: teamB });
    const nora = await person(tenantId, "Nora No-leads", noLeadsRole);
    const pooja = { ...(await person(tenantId, "Pooja Partner", partnerRole)), isPartner: true };
    const omar = await person(otherTenantId, "Omar Other", await role(otherTenantId, "Admin", { recordAccess: "ALL", modules: { admin: "full" } }), { admin: true });
    const offAdmin = await person(offTenantId, "Olga Off", await role(offTenantId, "Admin", { recordAccess: "ALL", modules: { admin: "full" } }), { admin: true });
    const as = <T>(user: any, run: () => Promise<T>) => runWithTenantContext({ tenantId: user.tenantId, userId: user.id, roleId: null }, run);

    // ---- Templates, leads, chats ----------------------------------------------------------------------------
    const template = async (name: string, category: string) => {
      const id = randomUUID();
      await q(`insert into public."WhatsAppTemplate" (id, "tenantId", "connectionId", source, name, language, category, status) values ($1, $2, $3, 'SYNCED', $4, 'en', $5, 'APPROVED')`, [id, tenantId, C1, name, category]);
      return { id, name };
    };
    const T1 = await template("welcome_offer", "MARKETING"), T2 = await template("fee_reminder", "UTILITY");
    const camp1 = { id: randomUUID(), name: "Diwali offer" }, camp2 = { id: randomUUID(), name: "Scholarship" };
    let national = 7000000000 + ((process.pid % 8999) * 100_000) + (Date.now() % 90_000);
    const lead = async (name: string, ownerId: string | null) => {
      const id = randomUUID(), phone = `+91${++national}`;
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, '91', $6, $7, now())`, [id, tenantId, objects[tenantId], name, phone, phone.slice(3), ownerId]);
      return { id, phone, name };
    };
    const chat = async (of: { id: string; phone: string } | null, numberId: string, contactName: string | null = null) => {
      const id = randomUUID();
      await q(`insert into public."WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "contactName", "leadId") values ($1, $2, $3, $4, $5, $6)`, [id, tenantId, numberId, of?.phone ?? `+91${++national}`, contactName, of?.id ?? null]);
      return id;
    };
    const anil = await lead("Anil Kumar", nikhil.id), bhavna = await lead("Bhavna Shah", nikhil.id), divya = await lead("Divya Nair", ravi.id), farhan = await lead("Farhan Ali", bina.id);
    const sunil = await lead("Shared Sunil", bina.id), harsh = await lead("Harsh Jain", mina.id), pari = await lead("Pari Partner-lead", pooja.id), omkar = await lead("Ownerless Omkar", null);
    await q(`insert into "RecordShare" (id, "tenantId", "recordType", "recordId", "sharedUserIds") values ($1, $2, 'LEAD', $3, $4)`, [randomUUID(), tenantId, sunil.id, [ravi.id]]);
    const cA = await chat(anil, N1), cB = await chat(bhavna, N1), cD = await chat(divya, N2), cF = await chat(farhan, N1), cS = await chat(sunil, N1), cH = await chat(harsh, N3), cP = await chat(pari, N1);
    const cU = await chat(null, N1, "Walk-in Wali"), cO = await chat(omkar, N2);

    // ---- The messages. Times are the workspace's (IST). Statuses, sources and pricing as Meta and the CRM store them.
    type M = { in?: true; kind?: string; body?: string | null; status?: string; by?: any; auto?: true; campaign?: { id: string; name: string }; template?: { id: string; name: string }; error?: string; pricing?: Record<string, unknown>; media?: Record<string, unknown> };
    const ids: Record<string, string> = {};
    const say = async (key: string, chatId: string, day: string, time: string, m: M = {}) => {
      const id = (ids[key] = randomUUID());
      const status = m.in ? "RECEIVED" : m.status ?? "SENT";
      const went = ["ACCEPTED", "SENT", "DELIVERED", "READ"].includes(status);
      const at = `(($5::date + $6::time) at time zone '${ZONE}')`;
      // "createdAt" is when a message reached the CRM: here the same moment as the message itself.
      await q(`insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, media, "templateId", "templateSnapshot", status, "errorCode", source, "sentBy", pricing, "occurredAt", "createdAt", "sentAt", "deliveredAt", "readAt")
               values ($1, $2, $3, $4, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, ${at}, ${at}, case when $17 then ${at} end, case when $18 then ${at} + interval '1 minute' end, case when $19 then ${at} + interval '2 minutes' end)`,
        [id, tenantId, chatId, m.in ? "IN" : "OUT", day, time, m.kind ?? (m.template ? "TEMPLATE" : "TEXT"), m.body === undefined ? (m.template ? "Hello from the school" : m.in ? "A question" : "An answer") : m.body, m.media ? JSON.stringify(m.media) : null,
          m.template?.id ?? null, m.template ? JSON.stringify({ name: m.template.name, language: "en", components: [], ...(m.campaign ? { campaign: m.campaign } : {}) }) : null,
          status, m.error ?? null, m.in ? "CUSTOMER" : m.by ? "USER" : "AUTOMATION", m.by?.id ?? null, m.pricing ? JSON.stringify(m.pricing) : null, went, status === "DELIVERED" || status === "READ", status === "READ"]);
    };
    const marketing = { category: "marketing", billable: true }, utility = { category: "utility", billable: true }, service = { category: "service", billable: false };
    // Anil's chat (Nikhil's lead, our first number). Two old messages test "replied within 7 days" at its edge.
    await say("A00", cA, D[10], "09:00:00", { by: nikhil, status: "READ" });                 // 7 days and 1 hour before the customer wrote: not replied
    await say("A0", cA, D[10], "12:00:00", { by: nikhil, status: "READ" });                  // 6 days 22 hours before: replied
    await say("A1", cA, D[3], "10:00:00", { in: true, body: "Hello, what are the fees?" });  // a wait starts
    await say("A2", cA, D[3], "10:04:00", { by: nikhil, status: "READ" });                   // answered after 240 seconds
    await say("A3", cA, D[3], "10:30:00", { by: nikhil, status: "DELIVERED", template: T1, pricing: marketing });
    await say("A4", cA, D[2], "23:59:30", { in: true, body: "One more question" });          // the last half minute of the day there
    await say("A5", cA, D[1], "00:00:30", { by: nikhil, status: "SENT" });                   // the next day there, the same day in UTC; answered after 60 seconds
    // Bhavna's chat (Nikhil's lead): an automation's template fails, a campaign's is read, and she writes STOP.
    await say("B1", cB, D[2], "09:00:00", { auto: true, status: "FAILED", error: "NOT_REACHABLE", template: T2 });
    await say("B2", cB, D[2], "09:05:00", { auto: true, status: "READ", template: T1, campaign: camp1, pricing: marketing });
    await say("B3", cB, D[2], "11:00:00", { in: true, body: "STOP" });                       // a STOP reply; nobody answers it
    // Divya's chat (Ravi's lead, our second number): a photo, an automatic answer that doesn't end the wait, then Ravi.
    await say("D1", cD, D[3], "15:00:00", { in: true, kind: "IMAGE", body: null, media: { fileName: "marksheet.jpg", mimeType: "image/jpeg", state: "READY" } });
    await say("D2", cD, D[3], "15:10:00", { auto: true, status: "DELIVERED" });
    await say("D3", cD, D[3], "16:59:00", { by: ravi, status: "DELIVERED" });                // answered after 7,140 seconds
    await say("D4", cD, D[1], "12:00:00", { by: ravi, status: "UNKNOWN", error: "NO_ANSWER" });
    // Farhan's chat (Bina's lead): a campaign, his answer, and the admin replies.
    await say("F1", cF, D[1], "10:00:00", { auto: true, status: "SENT", template: T1, campaign: camp1, pricing: marketing });
    await say("F2", cF, D[1], "10:20:00", { in: true, body: "Interested" });
    await say("F3", cF, D[1], "10:26:00", { by: asha, status: "DELIVERED", pricing: service });   // answered after 360 seconds, by the admin
    // Sunil's chat (Bina's lead, shared with Ravi): Ravi answers.
    await say("S1", cS, D[2], "14:00:00", { in: true, body: "Hi from Sunil" });
    await say("S2", cS, D[2], "14:02:00", { by: ravi, status: "READ", pricing: service });        // answered after 120 seconds
    // Harsh's chat (Mina's lead, the second account's number). His message holds a phone number.
    await say("H1", cH, D[3], "09:00:00", { by: mina, status: "DELIVERED", template: T2, pricing: utility });
    await say("H2", cH, D[3], "09:30:00", { in: true, body: "My number is 9876512345, call me" }); // nobody answers
    // The partner's own lead: one refused, one still waiting to be sent.
    await say("P1", cP, D[1], "16:00:00", { by: pooja, status: "FAILED", error: "WINDOW_CLOSED" });
    await say("P2", cP, D[1], "16:05:00", { by: pooja, status: "QUEUED", template: T2 });
    // Someone who isn't a lead: a question nobody answers, then "stop all."
    await say("U1", cU, D[2], "20:00:00", { in: true, body: "Is admission open?" });
    await say("U2", cU, D[2], "20:30:00", { in: true, body: "stop all." });
    // A lead nobody owns: a campaign Meta refused twice, for two reasons.
    await say("O1", cO, D[1], "08:00:00", { auto: true, status: "FAILED", error: "SENDING_LIMIT", template: T1, campaign: camp2 });
    await say("O2", cO, D[1], "08:01:00", { auto: true, status: "FAILED", error: "NOT_REACHABLE", template: T1, campaign: camp2 });
    await q(`update public."WhatsAppConversation" c set "lastInboundAt" = x.li, "lastReceivedAt" = x.li + interval '400 milliseconds', "lastMessageAt" = x.lm
               from (select "conversationId", max("occurredAt") filter (where direction = 'IN') as li, max("occurredAt") as lm from public."WhatsAppMessage" where "tenantId" = $1 group by 1) x where c.id = x."conversationId"`, [tenantId]);
    // "Waiting for a reply" is kept on the chat by the code that stores messages; for rows put in place here it is worked out once.
    await as(asha, () => inTenant(asha, (tx) => syncWaitingForWorkspace(tx, tenantId)));
    // Do not WhatsApp switched on for two leads today (the database stamps the time itself), off again for one, and another flag.
    const flag = (leadId: string, name: string, value: boolean) => q(`insert into "LeadContactFlagChange" (id, "tenantId", "leadId", flag, "oldValue", "newValue", source, "actorKind", "actorUserId") values ($1, $2, $3, $4, $5, $6, 'USER', 'USER', $7)`, [randomUUID(), tenantId, leadId, name, !value, value, asha.id]);
    await flag(bhavna.id, "doNotWhatsapp", true); await flag(farhan.id, "doNotWhatsapp", true); await flag(farhan.id, "doNotWhatsapp", false); await flag(anil.id, "doNotEmail", true);
    // Farhan is marked a second time the same day: the report counts him once (owner's answer of 26 Dec 2026).
    await flag(farhan.id, "doNotWhatsapp", true);

    const range = { from: D[3], to: D[0] };
    const report = (user: any, key: WhatsAppReportKey, params: Record<string, string> = range) => as(user, () => getWhatsAppReportForTenant(user, key, parseWhatsAppFilters(new URLSearchParams(params), user.id)));
    const pick = (row: any, names: string[]) => names.map((name) => row?.[name] ?? null);
    const STEPS = ["sent", "delivered", "read", "replied", "failed", "notConfirmed", "waiting", "received"];

    // ---- Messages: totals, by day, by our number, by source ---------------------------------------------------
    {
      const all = await report(asha, "whatsapp_messages");
      // Sent 10: A2 A3 A5 B2 D2 D3 F1 F3 S2 H1. Delivered 8 (not A5, F1). Read 3: A2 B2 S2. Replied 5: A2 A3 B2 F1 H1.
      // Not delivered 4: B1 P1 O1 O2. Not confirmed 1: D4. Waiting 1: P2. Received 9.
      equal(pick(all.totals, STEPS), [10, 8, 3, 5, 4, 1, 1, 9], "admin: the totals of the three days");
      near(all.totals.deliveryRate, 0.8, "delivery rate, of sent"); near(all.totals.readRate, 0.3, "read rate, of sent"); near(all.totals.replyRate, 0.5, "reply rate, of sent"); near(all.totals.failureRate, 4 / 15, "failure rate, of the 15 tried");
      const days = Object.fromEntries(all.trend.rows.map((row: any) => [row.day, pick(row, ["sent", "delivered", "read", "failed", "received", "replied"])]));
      equal(days[D[3]], [5, 5, 1, 0, 3, 3], "three days ago: A2 A3 D2 D3 H1 sent");
      // 23:59:30 belongs to this day and 00:00:30 to the next, although both are the same day in UTC.
      equal(days[D[2]], [2, 2, 2, 1, 5, 1], "two days ago: the message at 23:59:30 is received on this day");
      equal(days[D[1]], [3, 1, 0, 3, 1, 1], "yesterday: the answer at 00:00:30 is sent on this day");
      equal(days[D[0]], [0, 0, 0, 0, 0, 0], "today is there, with nothing");
      const byNumber = Object.fromEntries(all.numbers.map((row: any) => [row.number.slice(-1), pick(row, ["sent", "delivered", "read", "failed", "received", "replied"])]));
      equal(byNumber, { 1: [7, 5, 3, 2, 7, 4], 2: [2, 2, 0, 2, 1, 0], 3: [1, 1, 0, 0, 1, 1] }, "by our number");
      const bySource = Object.fromEntries(all.sources.map((row: any) => [row.source, pick(row, ["sent", "delivered", "read", "failed", "replied"])]));
      equal(bySource, { CHAT: [7, 6, 2, 1, 3], AUTOMATION: [1, 1, 0, 1, 0], CAMPAIGN: [2, 1, 1, 2, 2] }, "by source: chat, automation, campaign");
      equal(pick((await report(asha, "whatsapp_messages", {})).totals, STEPS), [12, 10, 5, 6, 4, 1, 1, 9], "all time adds the two old messages; only the one within 7 days counts as replied");
      equal(pick((await report(asha, "whatsapp_messages", { from: D[2], to: D[2] })).totals, STEPS), [2, 2, 2, 1, 1, 0, 0, 5], "one day alone");
      // Whose figures: a counsellor's own, a manager's team, a manager's reporting line, nobody else's.
      equal(pick((await report(nikhil, "whatsapp_messages")).totals, STEPS), [4, 3, 2, 3, 1, 0, 0, 3], "a counsellor: his own messages and his leads' chats");
      equal(pick((await report(ravi, "whatsapp_messages")).totals, STEPS), [3, 3, 1, 0, 0, 1, 0, 1], "a person with a shared lead: what he sent there is his, what the customer wrote there is its owner's");
      equal(pick((await report(meera, "whatsapp_messages")).totals, STEPS), [7, 6, 3, 3, 1, 1, 0, 4], "a manager: her team (Nikhil and Ravi)");
      equal(pick((await report(hari, "whatsapp_messages")).totals, STEPS), [1, 0, 0, 1, 0, 0, 0, 2], "a manager by reporting line: Bina's");
      equal(pick((await report(omar, "whatsapp_messages")).totals, STEPS), [0, 0, 0, 0, 0, 0, 0, 0], "another workspace's admin: nothing");
      await refused(() => report(pooja, "whatsapp_messages"), "REPORT_ACCESS_DENIED", "a partner login can't open the reports");
      await refused(() => report(nora, "whatsapp_messages"), "REPORT_ACCESS_DENIED", "nor can someone who may not read chats");
      await refused(() => report(offAdmin, "whatsapp_messages"), "MODULE_DISABLED:COMMUNICATIONS_WHATSAPP", "a workspace without WhatsApp is told so, as for any switched-off report");
      // The filters.
      equal(pick((await report(asha, "whatsapp_messages", { ...range, number: N2 })).totals, STEPS), [2, 2, 0, 0, 2, 1, 0, 1], "our second number");
      equal(pick((await report(asha, "whatsapp_messages", { ...range, account: C2 })).totals, STEPS), [1, 1, 0, 1, 0, 0, 0, 1], "the second account");
      equal(pick((await report(asha, "whatsapp_messages", { ...range, template: T1.id })).totals, STEPS), [3, 2, 1, 3, 2, 0, 0, 0], "one template");
      equal(pick((await report(asha, "whatsapp_messages", { ...range, source: "CAMPAIGN" })).totals, STEPS), [2, 1, 1, 2, 2, 0, 0, 0], "campaigns only");
      equal(pick((await report(asha, "whatsapp_messages", { ...range, owner: nikhil.id })).totals, STEPS), [4, 3, 2, 3, 1, 0, 0, 3], "the admin choosing one person sees that person's figures");
      equal(pick((await report(asha, "whatsapp_messages", { ...range, team: teamA })).totals, STEPS), [7, 6, 3, 3, 1, 1, 0, 4], "and one team's");
      // Choosing someone you may not see gives nothing, never their figures.
      equal(pick((await report(nikhil, "whatsapp_messages", { ...range, owner: ravi.id })).totals, STEPS), [0, 0, 0, 0, 0, 0, 0, 0], "a counsellor asking for a colleague's figures gets nothing");
      equal(pick((await report(nikhil, "whatsapp_messages", { ...range, team: teamB })).totals, STEPS), [0, 0, 0, 0, 0, 0, 0, 0], "nor another team's");
    }

    lap("messages report");
    // ---- Templates ----------------------------------------------------------------------------------------
    {
      const all = await report(asha, "whatsapp_templates");
      const rows = Object.fromEntries(all.templates.map((row: any) => [row.template, pick(row, ["sent", "delivered", "read", "replied", "failed", "waiting"])]));
      // Welcome offer: A3 B2 F1 sent, O1 O2 refused. Fee reminder: H1 sent, B1 refused, P2 waiting.
      equal(rows, { "Welcome offer (en)": [3, 2, 1, 3, 2, 0], "Fee reminder (en)": [1, 1, 0, 1, 1, 1] }, "each template's steps");
      const offer = all.templates.find((row: any) => row.template.startsWith("Welcome"));
      near(offer.deliveryRate, 2 / 3, "delivery rate"); near(offer.readRate, 1 / 3, "read rate"); near(offer.replyRate, 1, "reply rate"); near(offer.failureRate, 2 / 5, "failure rate, of the 5 tried");
      equal(all.templates.map((row: any) => row.category), ["Marketing", "Utility"], "with Meta's kind, most sent first");
      // Both ways (26 Dec 2026). Welcome offer: 2 delivered, 1 read, 3 replied. Read of delivered 1/2; three replied and one read, so replied of read stops at 100%.
      near(offer.readOfDelivered, 1 / 2, "read, of delivered"); near(offer.repliedOfRead, 1, "replied, of read, never over 100%"); near(offer.deliveredOfSent, 2 / 3, "delivered, of sent, is the delivery rate");
      const reminder = all.templates.find((row: any) => row.template.startsWith("Fee"));
      equal([reminder.readOfDelivered, reminder.repliedOfRead], [0, null], "nothing read: 0% of delivered, and no share of read at all (never 0%)");
      equal(pick(all.totals, ["sent", "failed"]), [4, 3], "the totals");
      equal((await report(nikhil, "whatsapp_templates")).templates.map((row: any) => [row.template, row.sent, row.failed]), [["Welcome offer (en)", 2, 0], ["Fee reminder (en)", 0, 1]], "a counsellor: the templates in his own chats");
      equal((await report(asha, "whatsapp_templates", { ...range, source: "CHAT" })).templates.map((row: any) => [row.template, row.sent]), [["Fee reminder (en)", 1], ["Welcome offer (en)", 1]], "templates people sent by hand");
    }

    // ---- People and teams ---------------------------------------------------------------------------------
    {
      const all = await report(asha, "whatsapp_people");
      const rows = Object.fromEntries(all.people.map((row: any) => [row.person, pick(row, ["sent", "byHand", "delivered", "read", "replied", "failed", "received"])]));
      equal(rows, {
        "Nikhil Owner": [4, 3, 3, 2, 3, 1, 3], "Ravi Other": [3, 2, 3, 1, 0, 0, 1], "Bina Reports": [1, 0, 0, 0, 1, 0, 2], "Asha Admin": [1, 1, 1, 0, 0, 0, 0],
        "Mina Masked": [1, 1, 1, 0, 1, 0, 1], "Pooja Partner": [0, 0, 0, 0, 0, 1, 0], "Nobody (no lead or no owner)": [0, 0, 0, 0, 0, 2, 2],
      }, "admin: each person's figures; chats without a lead or an owner are nobody's");
      equal(Object.fromEntries(all.teams.map((row: any) => [row.team, pick(row, ["people", "sent", "received"])])), { Admissions: [2, 7, 4], Renewals: [2, 2, 3], "No team": [2, 1, 0] }, "and each team's");
      equal((await report(meera, "whatsapp_people")).people.map((row: any) => row.person).sort(), ["Nikhil Owner", "Ravi Other"], "a manager sees her team's people and no one else");
      equal((await report(nikhil, "whatsapp_people")).people.map((row: any) => row.person), ["Nikhil Owner"], "a counsellor sees one line: his own");
      equal((await report(hari, "whatsapp_people")).people.map((row: any) => row.person), ["Bina Reports"], "a manager by reporting line sees the person below");
      equal((await report(ravi, "whatsapp_people")).teams.map((row: any) => [row.team, row.people]), [["Admissions", 1]], "a team's line adds up only the people the viewer can see");
    }

    // ---- Not delivered, by reason -------------------------------------------------------------------------
    {
      const all = await report(asha, "whatsapp_failures");
      equal(all.reasons.map((row: any) => [row.reason, row.failed]), [
        ["WhatsApp couldn't deliver to this number. It may not be on WhatsApp.", 2],
        ["Meta is limiting how many messages this WhatsApp account can send for now. See the account's limit and quality rating in WhatsApp Manager.", 1],
        ["The 24-hour reply time is over. Send a template instead.", 1],
      ], "reasons in the chat's words, most common first");
      equal(pick(all.totals, ["failed", "notConfirmed", "sent"]), [4, 1, 10], "the totals"); near(all.totals.failureRate, 4 / 15, "failure rate");
      equal((await report(nikhil, "whatsapp_failures")).reasons.map((row: any) => row.failed), [1], "a counsellor: the one in his lead's chat");
      equal((await report(meera, "whatsapp_failures")).totals.failed, 1, "a manager: her team's");
    }

    // ---- Reply times --------------------------------------------------------------------------------------
    {
      const all = await report(asha, "whatsapp_reply_times");
      // Answered: A1 240 s, A4 60 s, D1 7,140 s (the automation's message didn't end it), F2 360 s, S1 120 s.
      // Not answered: B3, H2, U1 (U2 is the same wait going on).
      equal(pick(all.totals, ["answered", "unanswered"]), [5, 3], "waits answered and not");
      near(all.totals.medianSeconds, 240, "the usual wait is the middle one"); near(all.totals.averageSeconds, 1584, "the average of 60, 120, 240, 360 and 7,140"); near(all.totals.slowestSeconds, 4428, "the slowest tenth");
      equal(all.bands.map((row: any) => row.chats), [3, 1, 1, 0, 0], "under 5 minutes, 5 to 30, 30 minutes to 2 hours, 2 to 24 hours, over a day");
      equal(Object.fromEntries(all.people.map((row: any) => [row.person, [row.answered, row.unanswered, row.medianSeconds]])), {
        "Nikhil Owner": [2, 1, 150], "Ravi Other": [2, 0, 3630], "Asha Admin": [1, 0, 360], "Mina Masked": [0, 1, null], "Nobody (no lead or no owner)": [0, 1, null],
      }, "an answered wait is the replier's; one nobody answered is the lead owner's");
      const days = Object.fromEntries(all.trend.rows.map((row: any) => [row.day, [row.answered, row.unanswered]]));
      equal([days[D[3]], days[D[2]], days[D[1]]], [[2, 1], [2, 2], [1, 0]], "a wait counts on the day it started: 23:59:30 is still that day");
      // Waiting now is the inbox's own figure.
      equal(all.totals.waitingNow, (await as(asha, () => inboxCounts(asha, {}))).WAITING, "waiting now is what the inbox counts for the admin");
      equal(all.totals.waitingNow, 3, "Bhavna, Harsh and the walk-in are waiting; a chat a person answered is not, whatever an automation sent since");
      const own = await report(nikhil, "whatsapp_reply_times");
      equal([own.totals.answered, own.totals.unanswered, own.totals.medianSeconds, own.totals.waitingNow], [2, 1, 150, (await as(nikhil, () => inboxCounts(nikhil, {}))).WAITING], "a counsellor: his own replies and his own leads' waits");
      const teamView = await report(meera, "whatsapp_reply_times");
      equal([teamView.totals.answered, teamView.totals.unanswered, teamView.totals.medianSeconds], [4, 1, 180], "a manager: her team's");
      equal((await report(asha, "whatsapp_reply_times", { ...range, number: N2 })).totals.answered, 1, "narrowed to one of our numbers");
      // In working hours too (26 Dec 2026). This workspace and its teams have no working hours: no figure is made up.
      equal(pick(all.totals, ["workingMeasured", "workingMedianSeconds", "workingAverageSeconds", "workingSlowestSeconds"]), [0, null, null, null], "no working hours anywhere: no working-hours figure");
      equal([all.workingHours, all.bands.map((row: any) => row.workingChats), all.people.map((row: any) => row.workingMedianSeconds).filter((value: unknown) => value !== null)], [{ measured: 0, notMeasured: 5, workspaceHours: false }, [null, null, null, null, null], []], "nor in the bands, nor for any person");
      const plain = presentReport("whatsapp_reply_times", all, range);
      ok(plain.notes.some((note) => note.startsWith("No working hours are set for this workspace or for these leads' owners' teams")), "the report says so, and where an admin sets them");
      equal([plain.figures[3].label, plain.figures[3].value, plain.figures[3].hint, plain.charts[0]?.series.length], ["Usual wait, in working hours", "—", "No working hours are set", 1], "a dash, not a figure; and no second set of bars");
    }

    // ---- Opt-outs and billing categories ----------------------------------------------------------------------
    {
      const all = await report(asha, "whatsapp_opt_outs");
      equal(all.totals, { stops: 2, marked: 2 }, "two STOP replies (one typed 'stop all.'), two leads marked Do not WhatsApp: the one marked twice today counts once");
      const days = Object.fromEntries(all.trend.rows.map((row: any) => [row.day, [row.stops, row.marked]]));
      equal([days[D[2]], days[D[0]]], [[2, 0], [0, 2]], "by day: the STOPs two days ago, the marks today");
      equal((await report(nikhil, "whatsapp_opt_outs")).totals, { stops: 1, marked: 1 }, "a counsellor: his own leads'");
      equal((await report(hari, "whatsapp_opt_outs")).totals, { stops: 0, marked: 1 }, "a manager by reporting line: Bina's lead");
      const bill = await report(asha, "whatsapp_billing");
      // With a category: A3 B2 F1 marketing, H1 utility, F3 S2 service (not billable). Without: A2 A5 D2 D3.
      equal(bill.categories.map((row: any) => [row.category, row.messages, row.billable, row.free]), [["Marketing", 3, 3, 0], ["Utility", 1, 1, 0], ["Service", 2, 0, 2]], "Meta's categories as counts, in Meta's order");
      equal(bill.totals, { withCategory: 6, billable: 4, withoutCategory: 4 }, "and how many had no category yet");
      ok(!/amount|price|cost|₹|\$/i.test(JSON.stringify(bill)), "no money anywhere in it");
      equal((await report(nikhil, "whatsapp_billing")).categories.map((row: any) => [row.category, row.messages]), [["Marketing", 2]], "a counsellor: his own");
    }


    lap("reports of the first workspace");
    // ---- A second workspace with working hours, on fixed days (owner's answers of 26 Dec 2026) -------------------
    // Reply times by the clock and in working hours, template rates of sent and of the step before, and
    // opt-outs once a day for each lead. Every expected figure is worked out by hand beside its messages.
    // Fixed days of 2026, all in the workspace's time zone (IST): Thu 1 Oct, Fri 2 Oct (a public holiday in
    // India), Mon 5 Oct; Thu 10 Dec, Fri 11, Sat 12, Sun 13, Mon 14 Dec.
    {
      const H = hoursTenantId;
      const [HN1, HN2] = numbers[H];
      const hTeam = async (name: string, hours: Record<string, unknown> | null, zone: string = ZONE) => {
        const id = randomUUID();
        await q(`insert into "Team" (id, "tenantId", name, "workingHours", timezone) values ($1, $2, $3, $4, $5)`, [id, H, name, hours ? JSON.stringify(hours) : null, zone]);
        return id;
      };
      // The Day team works Monday to Friday, 09:00 to 18:00. The Night desk works every night, 22:00 to 06:00.
      // The Gulf desk keeps the Day team's hours in Dubai's time (an hour and a half behind IST). One team has no hours.
      const dayTeam = await hTeam("Day team", { days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" }, ZONE);
      const nightDesk = await hTeam("Night desk", { days: [], start: "22:00", end: "06:00" }, ZONE);
      const gulfDesk = await hTeam("Gulf desk", { days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" }, "Asia/Dubai");
      const noHours = await hTeam("No hours team", null);
      const hAdminRole = await role(H, "Admin", { recordAccess: "ALL", modules: { admin: "full" } });
      const hAgentRole = await role(H, "Agent", { recordAccess: "OWN", modules });
      const hema = await person(H, "Hema Head", hAdminRole, { admin: true });
      const dev = await person(H, "Dev Day", hAgentRole, { teamId: dayTeam });
      const nisha = await person(H, "Nisha Night", hAgentRole, { teamId: nightDesk });
      const tara = await person(H, "Tara No-hours", hAgentRole, { teamId: noHours });
      const zara = await person(H, "Zara Gulf", hAgentRole, { teamId: gulfDesk });
      const hLead = async (name: string, ownerId: string) => {
        const id = randomUUID(), phone = `+91${++national}`;
        await q(`insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, '91', $6, $7, now())`, [id, H, objects[H], name, phone, phone.slice(3), ownerId]);
        return { id, phone };
      };
      const hChat = async (of: { id: string; phone: string } | null, numberId = HN1) => {
        const id = randomUUID();
        await q(`insert into public."WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "leadId") values ($1, $2, $3, $4, $5)`, [id, H, numberId, of?.phone ?? `+91${++national}`, of?.id ?? null]);
        return id;
      };
      const hTemplate = randomUUID();
      await q(`insert into public."WhatsAppTemplate" (id, "tenantId", "connectionId", source, name, language, category, status) values ($1, $2, $3, 'SYNCED', 'term_dates', 'en', 'UTILITY', 'APPROVED')`, [hTemplate, H, accounts[H][0]]);
      // One message at a time of the workspace's clock: the customer's (`by` null), a person's reply, or the template.
      const hSay = async (chatId: string, at: string, by: any | null, more: { body?: string; status?: string; template?: true } = {}) => {
        const status = by || more.template ? more.status ?? "DELIVERED" : "RECEIVED";
        const when = `($5::timestamp at time zone '${ZONE}')`;
        await q(`insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, "templateId", "templateSnapshot", status, source, "sentBy", "occurredAt", "createdAt", "sentAt", "deliveredAt", "readAt")
                 values ($1, $2, $3, $4, $6, $7, $8, $9, $10, $11, $12, ${when}, ${when}, case when $13 then ${when} end, case when $14 then ${when} end, case when $15 then ${when} end)`,
          [randomUUID(), H, chatId, by || more.template ? "OUT" : "IN", at, more.template ? "TEMPLATE" : "TEXT", more.body ?? (more.template ? "Term dates" : by ? "An answer" : "A question"),
            more.template ? hTemplate : null, more.template ? JSON.stringify({ name: "term_dates", language: "en", components: [] }) : null, status, more.template ? "AUTOMATION" : by ? "USER" : "CUSTOMER", by?.id ?? null,
            ["ACCEPTED", "SENT", "DELIVERED", "READ"].includes(status), status === "DELIVERED" || status === "READ", status === "READ"]);
      };

      // -- Reply times. Each wait: by the clock, then in working hours.
      const c1 = await hChat(await hLead("Hours lead one", dev.id)), c2 = await hChat(await hLead("Hours lead two", dev.id)), c3 = await hChat(await hLead("Hours lead three", nisha.id));
      const c4 = await hChat(await hLead("Hours lead four", tara.id)), c5 = await hChat(null), c6 = await hChat(await hLead("Hours lead six", zara.id));
      // W1, across a night (Day team): Thu 17:30 to Fri 09:45. Clock 16 h 15 min = 58,500 s. Working: Thu 17:30-18:00 and Fri 09:00-09:45 = 75 min = 4,500 s.
      await hSay(c1, "2026-12-10 17:30:00", null); await hSay(c1, "2026-12-11 09:45:00", dev);
      // W2, across a weekend (Day team's lead, answered by the admin): Fri 17:00 to Mon 10:00. Clock 65 h = 234,000 s. Working: Fri 17:00-18:00 and Mon 09:00-10:00 = 2 h = 7,200 s.
      await hSay(c1, "2026-12-11 17:00:00", null); await hSay(c1, "2026-12-14 10:00:00", hema);
      // W3, inside working hours: Mon 11:00 to 11:04. 240 s both ways.
      await hSay(c1, "2026-12-14 11:00:00", null); await hSay(c1, "2026-12-14 11:04:00", dev);
      // Not answered: Mon 16:00.
      await hSay(c1, "2026-12-14 16:00:00", null);
      // W5, across a public holiday and a weekend (Day team): Thu 1 Oct 17:00 to Mon 5 Oct 09:30. Clock 88 h 30 min = 318,600 s.
      // The CRM's working hours have no list of holidays, so Fri 2 Oct is a working day: Thu 1 h + Fri 9 h + Mon 30 min = 10 h 30 min = 37,800 s.
      await hSay(c2, "2026-10-01 17:00:00", null); await hSay(c2, "2026-10-05 09:30:00", dev);
      // W4, wholly on a day off (Day team): Sat 10:00 to 12:00. Clock 7,200 s. Working 0 s.
      await hSay(c2, "2026-12-12 10:00:00", null); await hSay(c2, "2026-12-12 12:00:00", dev);
      // W6, hours that run past midnight (Night desk): Sun 23:00 to Mon 01:30. 9,000 s both ways.
      await hSay(c3, "2026-12-13 23:00:00", null); await hSay(c3, "2026-12-14 01:30:00", nisha);
      // W7 (Night desk): Mon 05:00 to Mon 23:00. Clock 18 h = 64,800 s. Working: 05:00-06:00 and 22:00-23:00 = 2 h = 7,200 s.
      await hSay(c3, "2026-12-14 05:00:00", null); await hSay(c3, "2026-12-14 23:00:00", nisha);
      // W8, a team without hours: Mon 12:00 to 12:10. Clock 600 s. Working: not measured until the workspace has hours; then 600 s.
      await hSay(c4, "2026-12-14 12:00:00", null); await hSay(c4, "2026-12-14 12:10:00", tara);
      // W9, a chat that isn't a lead, answered by the admin: Sat 09:00 to 11:30. Clock 9,000 s. Working: not measured; with workspace hours (Mon-Sat 10:00-19:00) 10:00-11:30 = 5,400 s.
      await hSay(c5, "2026-12-12 09:00:00", null); await hSay(c5, "2026-12-12 11:30:00", hema);
      // W11, a team in another time zone (Gulf desk, 09:00-18:00 in Dubai): Mon 09:00 to 11:30 IST is 07:30 to 10:00 there. Clock 9,000 s. Working: 09:00-10:00 Dubai = 3,600 s.
      await hSay(c6, "2026-12-14 09:00:00", null); await hSay(c6, "2026-12-14 11:30:00", zara);

      const hRange = { from: "2026-10-01", to: "2026-12-14" };
      const TIMES = ["medianSeconds", "averageSeconds", "slowestSeconds", "workingMedianSeconds", "workingAverageSeconds", "workingSlowestSeconds"];
      const nearAll = (row: any, expected: Array<number | null>, label: string) => { for (const [index, name] of TIMES.entries()) { if (expected[index] === null) equal(row[name], null, `${label}: ${name}`); else near(row[name], expected[index]!, `${label}: ${name}`); } };
      const before = await report(hema, "whatsapp_reply_times", hRange);
      equal(pick(before.totals, ["answered", "unanswered", "workingMeasured"]), [10, 1, 8], "ten waits answered, one not; eight of them can be measured in working hours");
      // By the clock, sorted: 240, 600, 7,200, 9,000, 9,000, 9,000, 58,500, 64,800, 234,000, 318,600. Middle 9,000; sum 710,940; nine tenths of the way 242,460.
      // In working hours (eight waits): 0, 240, 3,600, 4,500, 7,200, 7,200, 9,000, 37,800. Middle 5,850; sum 69,540; nine tenths of the way 17,640.
      nearAll(before.totals, [9000, 71094, 242460, 5850, 8692.5, 17640], "all waits, before the workspace has hours");
      equal(before.bands.map((row: any) => [row.chats, row.workingChats]), [[1, 2], [1, 0], [0, 2], [6, 4], [2, 0]], "the bands both ways: a weekend's wait is over a day by the clock and two hours of work");
      near(before.bands[3].share, 0.6, "share of a band, by the clock"); near(before.bands[3].workingShare, 0.5, "share of a band, in working hours, of the eight measured");
      equal(before.workingHours, { measured: 8, notMeasured: 2, workspaceHours: false }, "two waits have no working hours to be measured in");
      const beforePeople = Object.fromEntries(before.people.map((row: any) => [row.person, row]));
      equal(Object.fromEntries(before.people.map((row: any) => [row.person, pick(row, ["answered", "unanswered", "workingMeasured"])])),
        { "Dev Day": [4, 1, 4], "Hema Head": [2, 0, 1], "Nisha Night": [2, 0, 2], "Tara No-hours": [1, 0, 0], "Zara Gulf": [1, 0, 1] }, "each person's waits; the hours are the lead's owner's team's, whoever replied");
      // Dev: 240, 7,200, 58,500, 318,600 by the clock (middle 32,850); 0, 240, 4,500, 37,800 in working hours (middle 2,370).
      near(beforePeople["Dev Day"].medianSeconds, 32850, "Dev's usual wait by the clock"); near(beforePeople["Dev Day"].workingMedianSeconds, 2370, "Dev's usual wait in working hours");
      // The admin answered W2 (the Day team's lead: 7,200 s of work) and W9 (no lead, no workspace hours: not measured).
      near(beforePeople["Hema Head"].medianSeconds, 121500, "the admin's usual wait by the clock"); near(beforePeople["Hema Head"].workingMedianSeconds, 7200, "in working hours: only the wait that could be measured");
      near(beforePeople["Nisha Night"].medianSeconds, 36900, "the Night desk by the clock"); near(beforePeople["Nisha Night"].workingMedianSeconds, 8100, "the Night desk in its own hours, across midnight");
      equal(pick(beforePeople["Tara No-hours"], ["medianSeconds", "workingMedianSeconds", "workingAverageSeconds", "workingSlowestSeconds"]), [600, null, null, null], "a team without hours, in a workspace without hours: no working-hours figure, never a made-up one");
      near(beforePeople["Zara Gulf"].workingMedianSeconds, 3600, "a team's hours are read in the team's own time zone");
      const beforeView = presentReport("whatsapp_reply_times", before, hRange);
      equal(beforeView.figures.map((item) => item.label), ["Waiting now", "Answered", "Usual wait, by the clock", "Usual wait, in working hours", "Not answered"], "the two usual waits side by side, each named");
      ok(beforeView.notes.some((note) => note.startsWith("2 of the 10 answered waits have no working-hours figure")), "the report says how many waits couldn't be measured in working hours, and why");
      equal(beforeView.tables.find((item) => item.key === "people")!.columns.map((column) => column.label),
        ["Person", "Team", "Answered", "Usual wait, by the clock", "Usual wait, in working hours", "Average, by the clock", "Average, in working hours", "Slowest tenth over, by the clock", "Slowest tenth over, in working hours", "Not answered"], "every duration column twice, each named");
      equal(beforeView.charts[0]?.series.map((item) => item.label), ["Waits, by the clock", "Waits, in working hours"], "the chart draws both");
      // The workspace gets hours for reports: Monday to Saturday, 10:00 to 19:00. Teams with their own hours keep them.
      await q(`update "TenantConfig" set "featureFlags" = coalesce("featureFlags", '{}'::jsonb) || jsonb_build_object('callReports', $2::jsonb) where "tenantId" = $1`, [H, JSON.stringify({ workingHours: { days: [1, 2, 3, 4, 5, 6], start: "10:00", end: "19:00" } })]);
      const after = await report(hema, "whatsapp_reply_times", hRange);
      // W8 is now 600 s and W9 5,400 s. All ten: 0, 240, 600, 3,600, 4,500, 5,400, 7,200, 7,200, 9,000, 37,800. Middle 4,950; sum 75,540; nine tenths of the way 11,880.
      nearAll(after.totals, [9000, 71094, 242460, 4950, 7554, 11880], "all waits, once the workspace has hours: the clock figures don't move");
      equal([after.workingHours, after.bands.map((row: any) => row.workingChats)], [{ measured: 10, notMeasured: 0, workspaceHours: true }, [2, 1, 3, 4, 0]], "every wait is measured now");
      const afterPeople = Object.fromEntries(after.people.map((row: any) => [row.person, row]));
      near(afterPeople["Tara No-hours"].workingMedianSeconds, 600, "a team without hours uses the workspace's"); near(afterPeople["Hema Head"].workingMedianSeconds, 6300, "a chat without a lead uses the workspace's: 5,400 and 7,200");
      near(afterPeople["Dev Day"].workingMedianSeconds, 2370, "a team with hours keeps its own");
      ok(!presentReport("whatsapp_reply_times", after, hRange).notes.some((note) => /working-hours figure|No working hours/.test(note)), "nothing left to say about missing hours");
      // The file has both, with the unit in each heading.
      const timesFile = await as(hema, () => reportExportSheets(hema, "whatsapp_reply_times", hRange, ZONE, "data"));
      const devLine: any = timesFile.sheets.find((sheet) => sheet.title === "Who replied")!.rows.find((row: any) => row.Person === "Dev Day");
      equal(Object.keys(devLine), ["Person", "Team", "Answered", "Usual wait, by the clock (seconds)", "Usual wait, in working hours (seconds)", "Average, by the clock (seconds)", "Average, in working hours (seconds)", "Slowest tenth over, by the clock (seconds)", "Slowest tenth over, in working hours (seconds)", "Not answered"], "the file's columns, each naming its measure");
      equal([devLine["Usual wait, by the clock (seconds)"], devLine["Usual wait, in working hours (seconds)"]], [32850, 2370], "and the same figures as the page");
      equal(Object.keys(timesFile.sheets.find((sheet) => sheet.title === "How long customers waited")!.rows[0]), ["Wait", "Waits, by the clock", "Share, by the clock (%)", "Waits, in working hours", "Share, in working hours (%)"], "the bands in the file, both ways");
      // A counsellor sees his own; the manager's and the admin's views of him agree.
      const devOwn = await report(dev, "whatsapp_reply_times", hRange);
      equal(pick(devOwn.totals, ["answered", "unanswered", "workingMeasured"]), [4, 1, 4], "a counsellor: his own replies and his own lead's unanswered wait");
      near(devOwn.totals.workingMedianSeconds, 2370, "with the same working-hours figure the admin sees for him");

      // -- Template rates, both ways. September: one template, ten messages, each in its own chat.
      // Read and answered; read (three); delivered; delivered and answered (read receipts off); sent (two); refused; waiting to send.
      const sends: Array<[string, boolean]> = [["READ", true], ["READ", false], ["READ", false], ["READ", false], ["DELIVERED", false], ["DELIVERED", true], ["SENT", false], ["SENT", false], ["FAILED", false], ["QUEUED", false]];
      for (const [status, answered] of sends) {
        const chatId = await hChat(null);
        await hSay(chatId, "2026-09-07 10:00:00", null, { template: true, status });
        if (answered) await hSay(chatId, "2026-09-08 09:00:00", null, { body: "Thank you" });
      }
      const september = { from: "2026-09-01", to: "2026-09-30" };
      const rates = await report(hema, "whatsapp_templates", september);
      const line = rates.templates[0];
      // Sent 8, delivered 6, read 4, replied 2, refused 1, waiting 1.
      equal([line.template, ...pick(line, ["sent", "delivered", "read", "replied", "failed", "waiting"])], ["Term dates (en)", 8, 6, 4, 2, 1, 1], "the template's steps");
      near(line.deliveryRate, 6 / 8, "delivered, of sent"); near(line.readRate, 4 / 8, "read, of sent"); near(line.replyRate, 2 / 8, "replied, of sent");
      near(line.deliveredOfSent, 6 / 8, "delivered, of the step before (sent): the same figure"); near(line.readOfDelivered, 4 / 6, "read, of delivered"); near(line.repliedOfRead, 2 / 4, "replied, of read");
      near(line.failureRate, 1 / 9, "not delivered, of the 9 tried");
      near(rates.totals.readOfDelivered, 4 / 6, "the totals have both kinds too"); near(rates.totals.repliedOfRead, 2 / 4, "replied of read, in the totals");
      const ratesView = presentReport("whatsapp_templates", rates, september);
      equal(ratesView.tables.map((item) => item.columns.map((column) => column.label)), [
        ["Template", "Sent", "Delivered, of sent", "Read, of sent", "Read, of delivered", "Replied, of sent", "Replied, of read"],
        ["Template", "Kind", "Sent", "Delivered", "Read", "Replied", "Not delivered", "Not delivered, of tried"],
      ], "two tables that fit a screen: the rates side by side, each naming what it is a share of, then the counts");
      equal(ratesView.figures.map((item) => [item.label, item.value, item.hint]), [
        ["Templates sent", "8", undefined], ["Delivered, of sent", "75%", "6 delivered"], ["Read, of sent", "50%", "66.7% of delivered · 4 read"], ["Replied, of sent", "25%", "50% of read · 2 replied"], ["Not delivered, of tried", "11.1%", "1 not delivered"],
      ], "the headline figures say both");
      const ratesFile = await as(hema, () => reportExportSheets(hema, "whatsapp_templates", september, ZONE, "data"));
      equal(ratesFile.sheets[0].rows[0], { Template: "Term dates (en)", Sent: 8, "Delivered, of sent (%)": 75, "Read, of sent (%)": 50, "Read, of delivered (%)": 66.7, "Replied, of sent (%)": 25, "Replied, of read (%)": 50 }, "the file's first sheet: both kinds of rate, as numbers");
      equal(Object.keys(ratesFile.sheets[1].rows[0]), ["Template", "Kind", "Sent", "Delivered", "Read", "Replied", "Not delivered", "Not delivered, of tried (%)"], "and the counts on its second sheet");

      // -- Opt-outs: each lead once a day. August.
      const seven = await hLead("Hours lead seven", dev.id), eight = await hLead("Hours lead eight", nisha.id);
      const s7a = await hChat(seven), s7b = await hChat(seven, HN2), s8 = await hChat(eight), walkIn = await hChat(null);
      // Lead seven: STOP twice on 3 Aug, once on 4 Aug, and once more on 4 Aug to our other number. One for each day.
      await hSay(s7a, "2026-08-03 10:00:00", null, { body: "STOP" }); await hSay(s7a, "2026-08-03 15:00:00", null, { body: "stop" }); await hSay(s7a, "2026-08-04 09:00:00", null, { body: "Stop" });
      await hSay(s7b, "2026-08-04 12:00:00", null, { body: "STOP" });
      // Someone who isn't a lead: twice on 3 Aug. One.
      await hSay(walkIn, "2026-08-03 11:00:00", null, { body: "STOP" }); await hSay(walkIn, "2026-08-03 11:05:00", null, { body: "Unsubscribe!" });
      // Lead eight: half a minute before midnight and half a minute after. Two days of the workspace's calendar: one on each.
      await hSay(s8, "2026-08-05 23:59:30", null, { body: "STOP" }); await hSay(s8, "2026-08-06 00:00:30", null, { body: "STOP" });
      // Do not WhatsApp today: lead seven switched on, off and on again (one), lead eight switched on (one).
      const hFlag = (leadId: string, value: boolean) => q(`insert into "LeadContactFlagChange" (id, "tenantId", "leadId", flag, "oldValue", "newValue", source, "actorKind", "actorUserId") values ($1, $2, $3, 'doNotWhatsapp', $4, $5, 'USER', 'USER', $6)`, [randomUUID(), H, leadId, !value, value, hema.id]);
      await hFlag(seven.id, true); await hFlag(seven.id, false); await hFlag(seven.id, true); await hFlag(eight.id, true);
      const outs = await report(hema, "whatsapp_opt_outs", {});
      equal(outs.totals, { stops: 5, marked: 2 }, "eight STOP messages are five (each lead once a day); three switch-ons are two leads");
      const august = await report(hema, "whatsapp_opt_outs", { from: "2026-08-01", to: "2026-08-31" });
      const outDays = Object.fromEntries(august.trend.rows.filter((row: any) => row.stops || row.marked).map((row: any) => [row.day, [row.stops, row.marked]]));
      equal(outDays, { "2026-08-03": [2, 0], "2026-08-04": [1, 0], "2026-08-05": [1, 0], "2026-08-06": [1, 0] }, "by day: the same lead counts again on another day, and midnight is the workspace's");
      equal((await report(hema, "whatsapp_opt_outs", { from: dayOf(0), to: dayOf(0) })).totals, { stops: 0, marked: 2 }, "today: two leads marked, one of them twice");
      equal((await report(hema, "whatsapp_opt_outs", { from: "2026-08-04", to: "2026-08-04" })).totals, { stops: 1, marked: 0 }, "one day alone: lead seven once, though it wrote to two of our numbers");
      equal((await report(hema, "whatsapp_opt_outs", { number: HN2 })).totals.stops, 1, "narrowed to our second number");
      equal((await report(dev, "whatsapp_opt_outs", {})).totals, { stops: 2, marked: 1 }, "a counsellor: his own lead, once for each of its two days");
      equal((await q(`select count(*)::int as c from "LeadContactFlagChange" where "tenantId" = $1 and flag = 'doNotWhatsapp' and "newValue"`, [H]))[0].c, 3, "(the three switch-ons are all kept; only the report counts the lead once)");
    }

    // ---- Every report on its page and in a file -----------------------------------------------------------------
    const samples: Record<string, unknown> = {};
    for (const key of WHATSAPP_REPORT_KEYS) {
      samples[key] = await report(asha, key);
      const view = presentReport(key, samples[key], range);
      ok(!view.empty && view.figures.length >= 2 && view.figures.length <= 6 && view.tables.length > 0 && view.method.length > 20, `${key}: figures, a table and how it is counted`);
      ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/.test(JSON.stringify(view)), `${key}: no ids on the page`);
      const file = await as(asha, () => reportExportSheets(asha, key, range, ZONE, "data"));
      ok(file.title.startsWith("WhatsApp") && file.sheets.length > 0, `${key}: a file through the report export`);
      ok(presentReport(key, await report(omar, key), range).empty, `${key}: empty, not an error, where there is nothing`);
    }
    // The answers above as the presentation tests' "real responses" (tests/fixtures/inbuilt-reports.json), ids replaced.
    if (process.env.WHATSAPP_REPORTS_FIXTURES) {
      const { writeFileSync } = await import("node:fs");
      const known = new Map<string, string>();
      const text = JSON.stringify(samples, null, 1).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => known.get(id) ?? (known.set(id, `00000000-0000-4000-a000-${String(known.size + 1).padStart(12, "0")}`), known.get(id)!));
      writeFileSync(process.env.WHATSAPP_REPORTS_FIXTURES, text);
    }

    lap("the reports");
    // ---- The message log ----------------------------------------------------------------------------------
    const log = (user: any, params: Record<string, string> = {}) => as(user, () => listMessageLog(user, new URLSearchParams(params)));
    const keysOf = (page: LogPage) => page.rows.map((row) => Object.keys(ids).find((key) => ids[key] === row.id)!).sort();
    const sorted = (...keys: string[]) => keys.sort();
    {
      const all = await log(asha, { limit: "50" });
      equal([all.rows.length, all.total, all.next, all.totalIsCapped], [27, 27, null, false], "admin: every message of the workspace");
      equal(all.rows.slice(0, 3).map((row) => Object.keys(ids).find((key) => ids[key] === row.id)), ["P2", "P1", "D4"], "newest first");
      // 27 messages, 25 to a page: the second page has the two oldest, and nothing twice.
      const first = await log(asha), second = await log(asha, { after: first.next! });
      equal([first.rows.length, first.total, second.rows.length, second.next, new Set([...first.rows, ...second.rows].map((row) => row.id)).size], [25, 27, 2, null, 27], "paging: 25, then 2, no repeats and no gaps");
      equal(keysOf(second), ["A0", "A00"], "the last page is the oldest");
      await refused(() => log(asha, { after: "not a cursor" }), "REQUEST_INVALID", "a made-up place in the list is refused");
      // Filters.
      equal([(await log(asha, { direction: "IN" })).total, (await log(asha, { direction: "OUT" })).total], [9, 18], "direction");
      equal(await Promise.all(["FAILED", "READ", "WAITING", "UNKNOWN", "RECEIVED", "DELIVERED", "SENT"].map(async (status) => (await log(asha, { status })).total)), [4, 5, 1, 1, 9, 5, 2], "latest status");
      equal([(await log(asha, { number: N2 })).total, (await log(asha, { account: C2 })).total, (await log(asha, { account: C1 })).total], [6, 2, 25], "our number and account");
      equal([(await log(asha, { template: T1.id })).total, (await log(asha, { template: T2.id })).total], [5, 3], "template");
      equal([(await log(asha, { source: "CHAT" })).total, (await log(asha, { source: "AUTOMATION" })).total, (await log(asha, { source: "CAMPAIGN" })).total], [12, 2, 4], "source");
      equal([keysOf(await log(asha, { sender: ravi.id })), (await log(asha, { sender: nikhil.id })).total], [sorted("D3", "D4", "S2"), 5], "who sent it");
      equal([(await log(asha, { team: teamA })).total, (await log(asha, { team: teamB })).total], [15, 5], "team: the sender's, or for the rest the lead owner's");
      equal((await log(asha, { lead: anil.id })).total, 7, "one lead");
      equal(keysOf(await log(asha, { from: D[2], to: D[2] })), sorted("A4", "B1", "B2", "B3", "S1", "S2", "U1", "U2"), "a day of the workspace's calendar: 23:59:30 is in, 00:00:30 is out");
      equal(keysOf(await log(asha, { direction: "OUT", status: "FAILED", number: N2 })), sorted("O1", "O2"), "filters together");
      equal([(await log(asha, { search: "anil" })).total, (await log(asha, { search: anil.phone.slice(-6) })).total, (await log(asha, { search: "Walk-in" })).total, (await log(asha, { search: "nobody by this name" })).total], [7, 7, 2, 0], "search by lead name, by number, by the customer's WhatsApp name");
      // What a row says.
      const row = (page: LogPage, key: string) => page.rows.find((item) => item.id === ids[key])!;
      equal(pick(row(all, "B2"), ["direction", "line", "source", "sourceText", "sender", "status", "statusText"]), ["OUT", "Template: Welcome offer", "CAMPAIGN", "Campaign: Diwali offer", null, "READ", "Read"], "a campaign's message: the template, the campaign by name, its status");
      equal(pick(row(all, "A2"), ["source", "sourceText", "sender", "line"]), ["CHAT", "Chat message", "Nikhil Owner", "An answer"], "a person's message: who sent it and one line of it");
      equal([row(all, "A1").who.leadId, row(all, "A1").who.name, row(all, "A1").number.name], [anil.id, "Anil Kumar", "Smoke School 1"], "the lead, linked, and our number");
      equal([row(all, "U1").who.leadId, row(all, "U1").who.name, !!row(all, "U1").who.phone], [null, "Walk-in Wali", true], "someone who isn't a lead: their WhatsApp name and number");
      equal(row(all, "D1").line, "Photo: marksheet.jpg", "a photo says what it is");
      // Who sees what.
      equal(keysOf(await log(nikhil, { limit: "50" })), sorted("A00", "A0", "A1", "A2", "A3", "A4", "A5", "B1", "B2", "B3"), "a counsellor: his own leads' chats");
      equal(keysOf(await log(ravi, { limit: "50" })), sorted("D1", "D2", "D3", "D4", "S1", "S2"), "a person with a shared lead: his own and the shared lead's chat");
      equal((await log(meera, { limit: "50" })).total, 14, "a manager: her team's leads' chats (not the lead shared with one of them)");
      equal(keysOf(await log(hari, { limit: "50" })), sorted("F1", "F2", "F3", "S1", "S2"), "a manager by reporting line: the chats of the person below");
      equal([(await log(omar)).total, (await log(omar, { lead: anil.id })).total, (await log(omar, { search: "anil" })).total], [0, 0, 0], "another workspace's admin: nothing, whatever is asked");
      await refused(() => log(nora), "NOT_ALLOWED", "someone who may not read chats is refused");
      await refused(() => log(offAdmin), "WHATSAPP_OFF", "a workspace without WhatsApp is refused");
      equal((await log(nikhil, { sender: ravi.id })).total, 0, "a filter never widens what a person may see");
      // Partner logins: only when the workspace lets them, and only their own leads' chats.
      await refused(() => log(pooja), "NOT_ALLOWED", "a partner login is refused while partners may not use WhatsApp");
      await q(`insert into public."WhatsAppSettings" ("tenantId", "partnerAccess") values ($1, true) on conflict ("tenantId") do update set "partnerAccess" = true`, [tenantId]);
      equal(keysOf(await log(pooja)), sorted("P1", "P2"), "once the workspace allows it, the partner sees its own lead's chat and no other");
      equal((await as(pooja, () => messageLogOptions(pooja))).canExport, false, "and is never offered an export");
      // A hidden phone number: never shown, never found by its digits, taken out of the message text.
      const masked = await log(mina);
      equal(keysOf(masked), sorted("H1", "H2"), "the masked counsellor sees her own lead's chat");
      equal(masked.rows.map((item) => [item.who.phone, item.who.phoneHidden, item.who.name]), [[null, true, "Harsh Jain"], [null, true, "Harsh Jain"]], "without the number");
      ok(!JSON.stringify(masked).includes("9876512345") && !JSON.stringify(masked.rows.map((item) => [item.who, item.line, item.number])).includes(harsh.phone.slice(-6)), "neither the lead's number nor the one typed in the message is in the answer");
      equal([(await log(mina, { search: harsh.phone.slice(-6) })).total, (await log(mina, { search: "98765" })).total, (await log(mina, { search: "Harsh" })).total], [0, 0, 2], "typing digits finds nothing; the name still does");
      // One message opened.
      const read = await as(asha, () => getMessageLogEntry(asha, ids.A2));
      equal(read.steps.map((step) => [step.label, !!step.at]), [["Queued", true], ["Sent", true], ["Delivered", true], ["Read", true]], "each step with its time");
      equal([read.note, read.billing, read.message.body, read.chatId], [null, null, "An answer", cA], "no failure, no category, and the message itself for 'View message'");
      const failed = await as(asha, () => getMessageLogEntry(asha, ids.B1));
      equal([failed.note, failed.steps.at(-1)?.label, failed.template], [{ label: "Why it wasn't delivered", text: "WhatsApp couldn't deliver to this number. It may not be on WhatsApp." }, "Not delivered", "Fee reminder"], "a failure in the chat's words, with its step");
      const billed = await as(asha, () => getMessageLogEntry(asha, ids.B2));
      equal([billed.billing, billed.campaign, billed.template], [{ category: "Marketing", billable: true }, "Diwali offer", "Welcome offer"], "Meta's billing category, when Meta sent one");
      equal((await as(asha, () => getMessageLogEntry(asha, ids.D4))).note, { label: "Not confirmed", text: "WhatsApp didn't confirm this message, so it may or may not have arrived. It won't be sent again by itself." }, "a message WhatsApp never confirmed says so");
      equal((await as(asha, () => getMessageLogEntry(asha, ids.A1))).steps.map((step) => step.label), ["Sent by the customer", "Reached the CRM"], "a received message has its own two steps");
      ok(!JSON.stringify(await as(mina, () => getMessageLogEntry(mina, ids.H2))).includes("9876512345"), "the opened message hides the number too");
      await refused(() => as(nikhil, () => getMessageLogEntry(nikhil, ids.D3)), "NOT_FOUND", "a message of a chat he may not open isn't there for him");
      await refused(() => as(omar, () => getMessageLogEntry(omar, ids.A2)), "NOT_FOUND", "nor for another workspace");
      // The filters' choices: only people this person may see.
      equal((await as(nikhil, () => messageLogOptions(nikhil))).people.map((item) => item.name), ["Nikhil Owner"], "a counsellor is offered himself as sender");
      equal((await as(meera, () => messageLogOptions(meera))).people.map((item) => item.name), ["Meera Manager", "Nikhil Owner", "Ravi Other"], "a manager her team");
      const choices = await as(asha, () => messageLogOptions(asha));
      equal([choices.numbers.length, choices.accounts.map((item) => item.name), choices.templates.map((item) => item.name), choices.canExport], [3, ["Main account", "Second account"], ["Fee reminder (en)", "Welcome offer (en)"], true], "the admin's choices");
    }

    lap("the log");
    // ---- The file goes through the export flow --------------------------------------------------------------
    {
      const request = (params: Record<string, string> = {}) => tableExportRequest("WHATSAPP_MESSAGES", params);
      equal(await as(asha, () => tableExportDenial(asha, request())), null, "the admin may export the log");
      equal(await as(pooja, () => tableExportDenial(pooja, request())), "PARTNER", "a partner login may not");
      equal(await as(nora, () => tableExportDenial(nora, request())), "ROLE", "nor someone who may not read chats");
      const noExport = { ...nikhil, permissionTemplates: [{ permissions: { actions: { lead: { view: true, export: false } } } }] };
      equal(await as(noExport, () => tableExportDenial(noExport, request())), "TEMPLATE:leads", "nor someone whose permission template takes Export for leads away");
      const file = await as(asha, () => fetchTableExport(asha, request({ direction: "OUT", status: "FAILED" }), ZONE));
      equal([file.title, file.rows.length, file.cut], ["WhatsApp messages", 4, null], "the file holds the filtered log");
      equal(Object.keys(file.rows[0]), ["Time", "Direction", "Lead", "Number", "Our number", "Message", "Source", "Sent by", "Status", "Sent", "Delivered", "Read", "Not delivered because", "Billing category"], "with readable columns");
      const own = await as(nikhil, () => fetchTableExport(nikhil, request(), ZONE));
      equal(own.rows.length, 10, "a counsellor's file holds only what his log shows");
      const hidden = await as(mina, () => fetchTableExport(mina, request(), ZONE));
      ok(hidden.rows.length === 2 && !("Number" in hidden.rows[0]) && !JSON.stringify(hidden.rows).includes("9876512345"), "a file for someone with numbers hidden has no numbers");
      equal((await as(asha, () => fetchTableExport(asha, { ...request(), selectedIds: [ids.A1, ids.B3] }, ZONE))).rows.length, 2, "ticked rows only");
      // The workspace's approval rule for a lead's phone applies to this file.
      equal(await as(asha, () => sensitiveColumnsForExport(tenantId, "REPORTS", request())), [], "no rule, no approval");
      await q(`insert into "ExportSensitiveFieldRule" (id, "tenantId", "moduleName", "fieldKey", "createdBy") values ($1, $2, 'LEADS', 'phone', $3)`, [randomUUID(), tenantId, asha.id]);
      equal(await as(asha, () => sensitiveColumnsForExport(tenantId, "REPORTS", request())), ["phone"], "with a rule on the lead's phone, the file needs approval");
      const queued = await as(asha, () => createExportRequestForUser(asha, { moduleName: "REPORTS", filters: request({ status: "FAILED" }), metadata: { exportScope: "FULL_VIEW" } }));
      equal([queued?.status, queued?.moduleName], ["PENDING_APPROVAL", "REPORTS"], "and waits for an admin, like every export with that field");
      await assert.rejects(as(pooja, () => createExportRequestForUser(pooja, { moduleName: "REPORTS", filters: request() })), /EXPORT_NOT_ALLOWED/, "a partner's request is refused at once"); checks++;
    }

    lap("the file");
    // ---- The connection log -------------------------------------------------------------------------------
    {
      const hash = () => randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
      const event = (connectionId: string, state: string, more: { payload?: unknown; errorCode?: string; attempts?: number; daysAgo?: number; minutesAgo?: number } = {}) =>
        q(`insert into public."WhatsAppWebhookEvent" (id, "tenantId", "connectionId", "payloadHash", payload, state, attempts, "errorCode", "receivedAt", "processedAt")
           values ($1, $2, $3, $4, $5, $6, $7, $8, now() - make_interval(days => $9, mins => $10), case when $6 <> 'PENDING' then now() end)`,
          [randomUUID(), tenantId, connectionId, hash(), more.payload ? JSON.stringify(more.payload) : null, state, more.attempts ?? 1, more.errorCode ?? null, more.daysAgo ?? 0, more.minutesAgo ?? 0]);
      const body = (value: unknown, field = "messages") => ({ object: "whatsapp_business_account", entry: [{ id: "1", changes: [{ field, value }] }] });
      await event(C1, "PROCESSED", { minutesAgo: 60 });
      await event(C1, "PENDING", { minutesAgo: 50, attempts: 0, payload: body({ messages: [{ from: "919999900000", text: { body: "SECRET TEXT" } }], contacts: [{ profile: { name: "Secret Name" } }] }) });
      await event(C1, "FAILED", { minutesAgo: 40, attempts: 8, errorCode: "PROCESSING_FAILED", payload: body({ statuses: [{ recipient_id: "919999900000", status: "delivered" }] }) });
      await event(C1, "PROCESSED", { minutesAgo: 30, errorCode: "ACCOUNT_NOT_CONNECTED" });
      await event(C1, "FAILED", { minutesAgo: 20, errorCode: "UNREADABLE" });
      await event(C1, "PENDING", { minutesAgo: 10, attempts: 2, errorCode: "LEAD_LOCKED", payload: body({ event: "APPROVED" }, "message_template_status_update") });
      await event(C1, "PROCESSED", { daysAgo: 31 });
      for (let index = 0; index < 25; index++) await event(C2, "PROCESSED", { minutesAgo: index });
      const logOf = (user: any, params: Record<string, string> = {}) => as(user, () => connectionLog(user, new URLSearchParams(params)));
      const first = await logOf(asha);
      equal([first.connectionId, first.events.total, first.connections.map((item) => item.name)], [C1, 6, ["Main account", "Second account"]], "the first account's events of the last 30 days");
      equal(first.events.rows.map((row) => [row.kind, row.result]), [
        ["Template review", "Being tried again"], ["Couldn't be read", "Failed"], ["Not kept once it is processed", "Skipped"], ["Delivery updates", "Failed"], ["Messages from customers", "Waiting to be processed"], ["Not kept once it is processed", "Processed"],
      ], "kind and result, newest first");
      equal([first.events.rows[0].code, first.events.rows[0].tries, !!first.events.rows[0].nextTryAt, first.events.rows[2].reason?.slice(0, 30)], ["LEAD_LOCKED", 2, true, "It was for a WhatsApp account "], "why, in words; a reason without words keeps its code");
      ok(!/SECRET|9199999|Secret Name/.test(JSON.stringify(first)), "never a message, a name or a phone number");
      equal(await Promise.all(["FAILED", "SKIPPED", "WAITING", "PROBLEMS"].map(async (result) => (await logOf(asha, { result })).events.total)), [2, 1, 2, 4], "narrowed by result");
      const pages = [await logOf(asha, { connection: C2 }), await logOf(asha, { connection: C2, events: "2" }), await logOf(asha, { connection: C2, events: "3" })];
      equal([pages.map((page) => page.events.rows.length), new Set(pages.flatMap((page) => page.events.rows.map((row) => row.id))).size, pages[0].events.total], [[10, 10, 5], 25, 25], "a page at a time from the server, nothing twice");
      // Health: each change is one audit line, written once.
      equal([first.now?.label, first.health.total], ["Not checked yet", 0], "a connection that was never checked has no history");
      await as(asha, () => inTenant(asha, (tx) => setHealth(tx, tenantId, C1, "TOKEN_INVALID")));          // found by a send: no person
      await as(asha, () => inTenant(asha, (tx) => setHealth(tx, tenantId, C1, "TOKEN_INVALID")));          // the same again: no new line
      await as(asha, () => inTenant(asha, (tx) => setHealth(tx, tenantId, C1, null, asha)));               // "Check now" by the admin
      // A send that works again flips the health without telling the log: it catches up when it is read.
      await q(`update public."WhatsAppConnection" set health = 'ERROR', "healthCode" = 'PAYMENT_REQUIRED', "checkedAt" = now() where id = $1`, [C1]);
      const after = await logOf(asha);
      equal(after.health.rows.map((row) => [row.label, row.before, row.by]), [
        ["Needs attention", "Working", "The CRM, while sending or checking"], ["Working", "Needs attention", "Asha Admin"], ["Needs attention", null, "The CRM, while sending or checking"],
      ], "each change once, newest first, with who found it");
      equal([after.health.rows[0].message, after.health.rows[2].message, after.now?.label], ["Meta needs a payment method on this WhatsApp Business account. Add one in Meta Business settings.", "Meta doesn't accept this access token. It may be mistyped, expired or removed. Make a new permanent token and enter it here.", "Needs attention"], "in the words the settings page uses");
      await logOf(asha);
      equal((await q(`select count(*)::int as c from "AuditLog" where "tenantId" = $1 and action = $2 and "entityId" = $3`, [tenantId, HEALTH_AUDIT_ACTION, C1]))[0].c, 3, "reading the log again writes nothing new");
      await refused(() => logOf(meera), "NOT_ALLOWED", "the connection log is for workspace admins");
      await refused(() => logOf(pooja), "NOT_ALLOWED", "not for a partner login");
      const others = await logOf(omar, { connection: C1 });
      ok(others.connectionId !== C1 && others.events.total === 0 && !JSON.stringify(others).includes(C1), "another workspace's admin gets its own accounts, never this one's");

      // ---- The kind of each event is kept (owner's answer of 26 Dec 2026) -------------------------------------
      // Through the real receiver: signed bodies, stored, processed, their content cleared. The app secret is made here.
      const appSecret = randomUUID() + randomUUID();
      await q(`update public."WhatsAppConnection" set secrets = $2 where id = $1`,
        [C1, JSON.stringify(sealSecretJson({ accessToken: randomUUID(), appSecret, verifyToken: randomUUID() }, { tenantId, purpose: "whatsapp.connection", ref: credentialRef("whatsapp.connection", C1) }))]);
      const account = (await q(`select "accountId" from public."WhatsAppConnection" where id = $1`, [C1]))[0].accountId as string;
      const deliver = async (changes: Array<{ field: unknown; value: unknown }>) => {
        const raw = Buffer.from(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: account, changes }], salt: randomUUID() }));
        const received = await receiveWebhook(C1, raw, `sha256=${createHmac("sha256", appSecret).update(raw).digest("hex")}`);
        assert.equal(received.result, "STORED");
        const eventId = (received as { eventId: string }).eventId;
        await processWebhookEvents({ eventId });
        // Another run on this database may have picked the event up first, as a second worker would.
        for (let tries = 0; tries < 100 && (await q(`select state from public."WhatsAppWebhookEvent" where id = $1`, [eventId]))[0].state === "PENDING"; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
        return { eventId, raw };
      };
      // A number that isn't this account's: the event is processed and nothing comes of it, as for any stray notice.
      const about = { messaging_product: "whatsapp", metadata: { phone_number_id: `stray-${n}` } };
      const aMessage = { from: "919999911111", id: `wamid.kind-${n}-1`, timestamp: "1766700000", type: "text", text: { body: "KIND SECRET TEXT" } };
      const aStatus = { id: `wamid.kind-${n}-2`, status: "delivered", timestamp: "1766700000", recipient_id: "919999911111" };
      const who = [{ wa_id: "919999911111", profile: { name: "Kind Secret Name" } }];
      const kept: string[] = [];
      kept.push((await deliver([{ field: "messages", value: { ...about, contacts: who, messages: [aMessage] } }])).eventId);
      kept.push((await deliver([{ field: "messages", value: { ...about, statuses: [aStatus] } }])).eventId);
      kept.push((await deliver([{ field: "messages", value: { ...about, contacts: who, messages: [{ ...aMessage, id: `wamid.kind-${n}-3` }], statuses: [{ ...aStatus, id: `wamid.kind-${n}-4` }] } }])).eventId);
      kept.push((await deliver([{ field: "message_template_status_update", value: { event: "APPROVED", message_template_name: `kind_secret_template_${n}`, message_template_language: "en" } }])).eventId);
      kept.push((await deliver([{ field: "account_update", value: { event: "KIND SECRET ACCOUNT NOTE" } }, { field: "phone_number_quality_update", value: { display_phone_number: "919999911111" } }])).eventId);
      // A name Meta might add one day, or one somebody wrote into a body: kept as "other", never as written.
      const strange = await deliver([{ field: "kind secret field 919999911111", value: { note: "KIND SECRET NOTE" } }]);
      kept.push(strange.eventId);
      const stored = await q(`select kind, state, payload is null as cleared from public."WhatsAppWebhookEvent" where id = any($1::text[]) order by "receivedAt"`, [kept]);
      equal(stored.map((row) => [row.kind, row.state, row.cleared]), [
        ["customer_messages", "PROCESSED", true], ["delivery_updates", "PROCESSED", true], ["customer_messages,delivery_updates", "PROCESSED", true],
        ["message_template_status_update", "PROCESSED", true], ["phone_number_quality_update,account_update", "PROCESSED", true], ["other", "PROCESSED", true],
      ], "each event keeps its kind in words from the fixed list, and its body is cleared once it is processed");
      const withKinds = await logOf(asha, { size: "25" });
      equal(withKinds.events.rows.slice(0, 6).map((row) => [row.kind, row.result]), [
        ["Another notice from Meta", "Processed"], ["Number quality, Account update", "Processed"], ["Template review", "Processed"],
        ["Messages from customers, Delivery updates", "Processed"], ["Delivery updates", "Processed"], ["Messages from customers", "Processed"],
      ], "the log names the kind of a processed event, newest first");
      equal(withKinds.events.rows.slice(6).map((row) => row.kind), ["Template review", "Couldn't be read", "Not kept once it is processed", "Delivery updates", "Messages from customers", "Not kept once it is processed"],
        "events stored before the kind was kept are worded as before");
      const everyKind = (await q(`select coalesce(string_agg(kind, '|'), '') as kinds from public."WhatsAppWebhookEvent" where "tenantId" = $1`, [tenantId]))[0].kinds as string;
      ok(!/SECRET|secret|9199999|Kind/.test(JSON.stringify(withKinds)) && /^[a-z_,|]+$/.test(everyKind), "never a message, a name, a number or Meta's own wording: not in the log, not in the kept kind");
      // The same body again is the same event: stored once, its kind unchanged.
      equal((await receiveWebhook(C1, strange.raw, `sha256=${createHmac("sha256", appSecret).update(strange.raw).digest("hex")}`)).result, "IGNORED", "Meta repeating a body adds no event");
      // A signed body that can't be read has no kind, and says so.
      const garbled = Buffer.from(`{"object": "whatsapp_business_account", "entry": [ ${n}`);
      equal((await receiveWebhook(C1, garbled, `sha256=${createHmac("sha256", appSecret).update(garbled).digest("hex")}`)).result, "UNREADABLE", "a body that can't be read is recorded without content");
      equal((await logOf(asha)).events.rows[0].kind, "Couldn't be read", "and without a kind");
      // Narrowed by kind: only events that kept one; with the result filter, both hold.
      const byKind = async (kind: string, more: Record<string, string> = {}) => (await logOf(asha, { kind, ...more })).events.total;
      equal(await Promise.all(["MESSAGES", "DELIVERY", "TEMPLATES", "ACCOUNT", "OTHER"].map((kind) => byKind(kind))), [2, 2, 1, 1, 1], "narrowed by kind (an event with two kinds is found by either)");
      equal([await byKind("ALL"), await byKind("nonsense"), await byKind("MESSAGES", { result: "FAILED" }), await byKind("messages", { result: "PROBLEMS" })], [13, 13, 0, 0], "All kinds and a made-up kind show everything; kind and result hold together");
      equal((await logOf(asha, { kind: "TEMPLATES" })).events.rows.map((row) => [row.kind, row.result]), [["Template review", "Processed"]], "the event before the kind was kept (a template review being tried again) isn't found by kind");
      equal((await logOf(omar, { connection: C1, kind: "MESSAGES" })).events.total, 0, "another workspace's admin finds nothing by kind either");
    }

    lap("the connection log");
    // ---- Hundreds of thousands of messages -------------------------------------------------------------------
    if (VOLUME > 0) {
      const bulk = async (sql: string, args: unknown[] = []) => (await bulkPool.query(sql, args)).rows as any[];
      const [V1] = numbers[volumeTenantId];
      const volumeTeams: string[] = [];
      for (let index = 1; index <= 6; index++) volumeTeams.push(await team(volumeTenantId, `T${index}`));
      const vAdmin = await person(volumeTenantId, "Vol Admin", await role(volumeTenantId, "Admin", { recordAccess: "ALL", modules: { admin: "full" } }), { admin: true });
      const vManager = await person(volumeTenantId, "Vol Manager", await role(volumeTenantId, "Manager", { recordAccess: "TEAM", modules }), { teamId: volumeTeams[0] });
      const vAgentRole = await role(volumeTenantId, "Agent", { recordAccess: "OWN", modules });
      const agents = await bulk(
        `insert into "User" (id, "tenantId", email, name, password, "roleId", status, "teamId", "createdAt", "updatedAt")
         select gen_random_uuid()::text, $1, 'wavol.' || g || '.' || $2 || '@smoke.invalid', 'Volume agent ' || g, 'x', $3, 'ACTIVE', ($4::uuid[])[1 + g % 6], now(), now() from generate_series(1, 60) g returning id, "teamId"`, [volumeTenantId, n, vAgentRole.id, volumeTeams]);
      const vAgent = { id: agents[0].id, tenantId: volumeTenantId, teamId: agents[0].teamId, isTenantAdmin: false, isPlatformAdmin: false, role: { permissions: vAgentRole.permissions } } as any;
      const vTemplate = randomUUID();
      await bulk(`insert into public."WhatsAppTemplate" (id, "tenantId", "connectionId", source, name, language, category, status) values ($1, $2, $3, 'SYNCED', 'volume_offer', 'en', 'MARKETING', 'APPROVED')`, [vTemplate, volumeTenantId, accounts[volumeTenantId][0]]);
      await bulk(
        `insert into "Lead" (id, "tenantId", "objectId", name, phone, "phoneCountryCode", "phoneNational", "ownerId", "updatedAt")
         select gen_random_uuid()::text, $1, $2, 'Volume lead ' || g, '+9162' || lpad(g::text, 8, '0'), '91', '62' || lpad(g::text, 8, '0'), ($3::text[])[1 + g % 60], now() from generate_series(1, $4::int) g`,
        [volumeTenantId, objects[volumeTenantId], agents.map((row) => row.id), VOLUME]);
      // Counted before rows that point to them: with old figures ("no rows") each of the many new rows may read the whole table, for minutes.
      await bulk(`analyze "Lead"`);
      await bulk(
        `insert into public."WhatsAppConversation" (id, "tenantId", "numberId", "contactPhone", "leadId")
         select gen_random_uuid()::text, $1, $2, l.phone, l.id from "Lead" l where l."tenantId" = $1`, [volumeTenantId, V1]);
      // The new rows are counted before a statement joins them: without that PostgreSQL guesses, and can take minutes.
      for (const table of [`"Lead"`, `"User"`, `public."WhatsAppConversation"`]) await bulk(`analyze ${table}`);
      // Twelve messages a chat over about 55 days, four of them at each instant, so pages meet ties. One in six
      // is a campaign's template; one chat in fifty has a message Meta refused.
      await bulk(
        `insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, "templateId", "templateSnapshot", status, "errorCode", source, "sentBy", "occurredAt", "createdAt", "sentAt")
         select gen_random_uuid()::text, $1, c.id, case when x.k % 6 in (0, 4) then 'IN' else 'OUT' end, case when x.k % 6 = 3 then 'TEMPLATE' else 'TEXT' end, 'Volume text ' || x.k,
                case when x.k % 6 = 3 then $2 end, case when x.k % 6 = 3 then jsonb_build_object('name', 'volume_offer', 'language', 'en', 'campaign', jsonb_build_object('id', 'vol-campaign', 'name', 'Volume campaign')) end,
                case when x.k % 6 in (0, 4) then 'RECEIVED' when x.k % 6 = 1 then 'READ' when x.k % 6 = 2 then 'DELIVERED' when x.k % 6 = 5 and c.n % 50 = 0 then 'FAILED' else 'SENT' end,
                case when x.k % 6 = 5 and c.n % 50 = 0 then 'NOT_REACHABLE' end,
                case when x.k % 6 in (0, 4) then 'CUSTOMER' when x.k % 6 = 3 then 'AUTOMATION' else 'USER' end, case when x.k % 6 in (1, 2, 5) then c.owner end, x.at, x.at,
                case when x.k % 6 in (1, 2, 3) or (x.k % 6 = 5 and c.n % 50 <> 0) then x.at end
           from (select c.id, l."ownerId" as owner, row_number() over (order by c.id) as n from public."WhatsAppConversation" c join "Lead" l on l.id = c."leadId" where c."tenantId" = $1) c
          cross join lateral (select k, date_trunc('second', now()) - make_interval(secs => (((c.n * 12 + k) / 4) * 80)::int) as at from generate_series(1, 12) k) x`, [volumeTenantId, vTemplate]);
      await bulk(`analyze public."WhatsAppMessage"`);
      await syncWaitingForWorkspace({ query: (sql: string, args?: unknown[]) => bulkPool.query(sql, args) } as never, volumeTenantId);
      await bulk(`update public."WhatsAppConversation" c set "lastInboundAt" = x.li, "lastReceivedAt" = x.li, "lastMessageAt" = x.lm
                    from (select "conversationId", max("occurredAt") filter (where direction = 'IN') as li, max("occurredAt") as lm from public."WhatsAppMessage" where "tenantId" = $1 group by 1) x where c.id = x."conversationId"`, [volumeTenantId]);
      for (const table of [`"Lead"`, `"User"`, `public."WhatsAppConversation"`, `public."WhatsAppMessage"`]) await bulk(`analyze ${table}`);
      const messages = VOLUME * 12;
      lap("the large workspace is built");
      // WHATSAPP_REPORTS_PLANS=1 also prints which indexes each request's statements used (=full: the plans).
      // Only printed, never judged: which index PostgreSQL picks depends on what else the database holds.
      const PLANS = process.env.WHATSAPP_REPORTS_PLANS;
      const pg = require("pg");
      const original = pg.Client.prototype.query;
      const statements: Array<{ text: string; values: unknown[] }> = [];
      if (PLANS) pg.Client.prototype.query = function patched(this: unknown, ...args: any[]) {
        const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
        if (typeof text === "string" && /WhatsApp(Message|Conversation)/.test(text) && /^\s*(select|with)\b/i.test(text)) statements.push({ text, values: (typeof args[0] === "string" ? args[1] : args[0]?.values) ?? [] });
        return original.apply(this, args);
      };
      const timed = async <T>(label: string, user: any, run: () => Promise<T>): Promise<T> => {
        statements.length = 0;
        const started = performance.now();
        const result = await as(user, run);
        const ms = Math.round(performance.now() - started);
        let used = "";
        if (PLANS) {
          const indexes = new Set<string>();
          for (const statement of statements.splice(0)) {
            const plan = (await bulk(`explain (analyze, costs off, timing off) ${statement.text}`, statement.values)).map((row) => row["QUERY PLAN"] as string);
            for (const line of plan) { const index = line.match(/Index (?:Only )?Scan(?: Backward)?(?: using| on) "?([A-Za-z0-9_]+)"?/); if (index) indexes.add(index[1]); if (/Seq Scan on "?WhatsAppMessage/.test(line)) indexes.add("(every message read)"); }
            if (PLANS === "full") console.log(`--- ${label}\n${plan.join("\n")}`);
          }
          used = `; indexes: ${[...indexes].sort().join(", ") || "none"}`;
        }
        console.log(`volume (${messages.toLocaleString("en-IN")} messages): ${label}: ${ms} ms${used}`);
        // Generous: a laptop under other load, or CI. The point is that nothing grows with every message.
        assert.ok(ms < 5000, `${label}: answered in ${ms} ms`);
        checks++;
        return result;
      };
      const vLog = (user: any, params: Record<string, string>) => listMessageLog(user, new URLSearchParams(params));
      // Paging through ties: ten pages of 100, never a repeat, never out of order, and the same set the database gives.
      let page = await timed("admin, log, first page", vAdmin, () => vLog(vAdmin, { limit: "100" }));
      equal([page.rows.length, page.totalIsCapped], [100, true], "a full page, and a count that stops at its limit");
      const walked = [...page.rows];
      for (let index = 2; index <= 10; index++) {
        page = await (index === 2 || index === 10 ? timed(`admin, log, page ${index}`, vAdmin, () => vLog(vAdmin, { limit: "100", after: page.next! })) : as(vAdmin, () => vLog(vAdmin, { limit: "100", after: page.next! })));
        walked.push(...page.rows);
      }
      equal(new Set(walked.map((row) => row.id)).size, 1000, "a thousand rows over ten pages, none twice");
      ok(walked.every((row, index) => index === 0 || walked[index - 1].at >= row.at), "newest first all the way");
      const expected = await bulk(`select id from public."WhatsAppMessage" where "tenantId" = $1 order by "occurredAt" desc, id desc limit 1000`, [volumeTenantId]);
      equal(walked.map((row) => row.id), expected.map((row) => row.id), "exactly the newest thousand, in the database's own order: no gaps");
      const failedCount = Math.floor(VOLUME / 50) * 2;
      equal((await timed("admin, log, only not delivered", vAdmin, () => vLog(vAdmin, { status: "FAILED", limit: "100" }))).total, failedCount, "a rare status is found and counted");
      ok((await timed("admin, log, search by name", vAdmin, () => vLog(vAdmin, { search: "lead 2999" }))).total >= 12, "search by lead name");
      ok((await timed("admin, log, search by number", vAdmin, () => vLog(vAdmin, { search: "6200002999" }))).total === 12, "search by number");
      ok((await timed("admin, log, one team", vAdmin, () => vLog(vAdmin, { team: volumeTeams[1] }))).rows.length === 25, "team filter");
      ok((await timed("admin, log, a template in the last week", vAdmin, () => vLog(vAdmin, { template: vTemplate, from: dayOf(7), to: dayOf(0) }))).rows.length === 25, "template and dates");
      equal((await timed("manager, log, first page", vManager, () => vLog(vManager, { limit: "100" }))).rows.length, 100, "a manager's page");
      equal((await timed("counsellor, log, first page", vAgent, () => vLog(vAgent, { limit: "100" }))).total, Math.floor(VOLUME / 60) * 12, "a counsellor's own leads' messages, counted");
      await timed("admin, log, filter choices", vAdmin, () => messageLogOptions(vAdmin));
      const month = { from: dayOf(29), to: dayOf(0) };
      const vReport = (user: any, key: WhatsAppReportKey, params: Record<string, string> = month) => getWhatsAppReportForTenant(user, key, parseWhatsAppFilters(new URLSearchParams(params), user.id));
      for (const key of WHATSAPP_REPORT_KEYS) await timed(`admin, ${key}, 30 days`, vAdmin, () => vReport(vAdmin, key));
      const everything = await timed("admin, whatsapp_messages, all time", vAdmin, () => vReport(vAdmin, "whatsapp_messages", {}));
      // By hand: of each chat's twelve messages four are received, two read, two delivered, two a campaign's (sent), and two sent or, in one chat in fifty, refused.
      equal(pick(everything.totals, ["received", "read", "delivered", "failed", "sent"]), [VOLUME * 4, VOLUME * 2, VOLUME * 4, failedCount, VOLUME * 8 - failedCount], "the whole workspace's figures");
      const teamTotals = (await timed("manager, whatsapp_messages, all time", vManager, () => vReport(vManager, "whatsapp_messages", {}))).totals;
      const teamChats = Number((await bulk(`select count(*)::int as c from "Lead" l join "User" u on u.id = l."ownerId" where l."tenantId" = $1 and u."teamId"::text = $2`, [volumeTenantId, volumeTeams[0]]))[0].c);
      equal(teamTotals.received, teamChats * 4, "a manager's figures are her team's");
      await timed("manager, whatsapp_people, 30 days", vManager, () => vReport(vManager, "whatsapp_people"));
      await timed("counsellor, whatsapp_messages, all time", vAgent, () => vReport(vAgent, "whatsapp_messages", {}));
      await timed("counsellor, whatsapp_reply_times, 30 days", vAgent, () => vReport(vAgent, "whatsapp_reply_times"));
      // A busy number: a hundred thousand events from Meta in the last days. The connection log still pages at once.
      const vConnection = accounts[volumeTenantId][0];
      // Most keep a kind (a message or a delivery update); one in a thousand is a template review; one in ten is from before the kind was kept.
      await bulk(`insert into public."WhatsAppWebhookEvent" (id, "tenantId", "connectionId", "payloadHash", state, attempts, "errorCode", "receivedAt", "processedAt", kind)
                  select gen_random_uuid()::text, $1, $2, md5(g::text) || md5('x' || g::text), case when g % 500 = 0 then 'FAILED' else 'PROCESSED' end, 1, case when g % 500 = 0 then 'PROCESSING_FAILED' end, now() - make_interval(secs => g * 20), now(),
                         case when g % 1000 = 7 then 'message_template_status_update' when g % 10 = 3 then null when g % 2 = 0 then 'customer_messages' else 'delivery_updates' end
                    from generate_series(1, 100000) g`, [volumeTenantId, vConnection]);
      await bulk(`analyze public."WhatsAppWebhookEvent"`);
      const vEvents = (params: Record<string, string>) => connectionLog(vAdmin, new URLSearchParams({ connection: vConnection, ...params }));
      const eventsPage = await timed("admin, connection log, first page", vAdmin, () => vEvents({}));
      equal([eventsPage.events.rows.length, eventsPage.events.total, eventsPage.events.totalIsCapped], [10, 10_000, true], "ten events, and a count that stops at its limit");
      equal((await timed("admin, connection log, page 500", vAdmin, () => vEvents({ events: "500", size: "50" }))).events.rows.length, 50, "a page far down the list");
      equal((await timed("admin, connection log, failed only", vAdmin, () => vEvents({ result: "FAILED" }))).events.total, 200, "the failed ones are found and counted");
      const rareKind = await timed("admin, connection log, a rare kind", vAdmin, () => vEvents({ kind: "TEMPLATES" }));
      equal([rareKind.events.total, rareKind.events.rows.every((row) => row.kind === "Template review")], [100, true], "a rare kind is found and counted through the whole month");
      equal((await timed("admin, connection log, a common kind", vAdmin, () => vEvents({ kind: "MESSAGES", events: "40", size: "50" }))).events.rows.length, 50, "a common kind, a page far down");
      // A report over more messages than it may go through says so at once and asks for a shorter period.
      const limited = (params: Record<string, string>) => as(vAdmin, () => getWhatsAppReportForTenant(vAdmin, "whatsapp_messages", parseWhatsAppFilters(new URLSearchParams(params), vAdmin.id), new Date(), { messageLimit: 10_000 }));
      await assert.rejects(limited({}), (error: any) => error?.name === "ReportTooLargeError" && /shorter period/.test(error.message), "too many messages for one report"); checks++;
      ok((await limited({ from: dayOf(3), to: dayOf(3) })).totals.received > 0, "a shorter period is answered");
      await timed("admin, the log as a file, one day", vAdmin, () => fetchTableExport(vAdmin, tableExportRequest("WHATSAPP_MESSAGES", { from: dayOf(3), to: dayOf(3) }), ZONE));
      pg.Client.prototype.query = original;
    }

    console.log(`WhatsApp reports smoke: ${checks} checks passed (${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
  } finally {
    if (!ending) {
      ending = true;
      await removeWorkspaces(sweep, tenants);
      await bulkPool.end();
      await closePool();
    }
  }
}

main().then(() => process.exit(0)).catch((error) => { console.error(error); process.exit(1); });
