/**
 * Local-only real-database check that a second press does nothing twice (audit of January 2027, BE-116 and INT-19): the
 * addresses a person creates with, asked twice at the same moment and again later with the same Idempotency-Key; the same
 * number called twice within 10 seconds; a public form sent twice within a minute. The phone system is a stand-in, and a
 * message stays in its queue: nothing is called or sent. Temporary workspace, removed afterwards.
 * Run: tsx scripts/second-press-smoke.ts
 */
import { createRequire } from "module";
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { POST as activities } from "../src/app/api/activities/route";
import { POST as caseComments } from "../src/app/api/cases/[id]/comments/route";
import { POST as cases } from "../src/app/api/cases/route";
import { POST as messages } from "../src/app/api/communications/outbox/route";
import { POST as redemptions } from "../src/app/api/gamification/me/redemptions/route";
import { POST as clickToCall } from "../src/app/api/integrations/telephony/click-to-call/route";
import { POST as notes } from "../src/app/api/notes/route";
import { POST as opportunities } from "../src/app/api/opportunities/route";
import { POST as publicForm } from "../src/app/api/public/forms/[identifier]/submit/route";
import { POST as tasks } from "../src/app/api/tasks/route";
import { FORM_CODE_FIELD } from "../src/lib/forms/code-protocol";
import { createFormForTenant, sendPublicFormCode, updateFormForTenant } from "../src/lib/repositories/forms-postgres";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { upsertGamificationSettingsForTenant, writeGamificationPointsLedgerEntry } from "../src/lib/server/gamification";
import { buildClickToCallPayloadForTenant } from "../src/lib/server/telephony-click-to-call";
import { createTelephonyCallLogForTenant, saveTelephonySettingsForTenant } from "../src/lib/server/telephony-settings";
import { setTelephonyTransportForTests } from "../src/lib/server/telephony-transport";
import { as, localPool, mcpFixtures, type Person } from "./lib/mcp-smoke";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const dnsPromises = require("node:dns/promises");
type Handler = (request: Request, context: any) => Promise<Response>;
type Answer = { status: number; body: any };

async function main() {
  process.env.JWT_SECRET ||= randomBytes(32).toString("hex");
  const pool = localPool(), q = (sql: string, args: unknown[] = []) => pool.query(sql, args), rows = async (sql: string, args: unknown[] = []) => (await q(sql, args)).rows as any[];
  const make = mcpFixtures(q);
  let checks = 0;
  const same = (got: unknown, want: unknown, label: string) => { assert.deepEqual(got, want, label); checks += 1; };
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks += 1; };
  const tenantId = await make.workspace("Second press check");
  try {
    for (const moduleKey of ["TELEPHONY", "GAMIFICATION", "SERVICE_DESK", "COMMUNICATIONS_EMAIL"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenantId, moduleKey]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone: "Asia/Kolkata", defaultPhoneCountry: "IN" } }]);
    const asha = await make.admin(tenantId), ravi = await make.admin(tenantId), kind = make.of(tenantId);
    const admin: any = await getCurrentUserById(asha.id);
    const lead = await make.lead(asha, "Nila Rao", "+919811100001", "nila@check.invalid"), other = await make.lead(asha, "Omar Das", "+919811100002", "omar@check.invalid");

    const tokens = new Map<string, string>();
    for (const who of [asha, ravi]) {
      const sid = randomUUID();
      await q(`insert into "UserSession" (id, "tenantId", "userId", "expiresAt") values ($1, $2, $3, now() + interval '1 day')`, [sid, tenantId, who.id]);
      tokens.set(who.id, jwt.sign({ sub: who.id, sid, tenantId, roleId: who.roleId, isPlatformAdmin: false, platformAdminId: null }, process.env.JWT_SECRET!, { expiresIn: "1h" }));
    }
    const post = (handler: Handler, body: unknown, key: string | null = null, who: Person = asha, params: Record<string, string> = {}): Promise<Answer> => as(who, async () => {
      const token = tokens.get(who.id)!;
      const answer = await handler(new Request("http://localhost:3000/api/check", { method: "POST", headers: { authorization: `Bearer ${token}`, cookie: `token=${token}`, "content-type": "application/json", ...(key ? { "idempotency-key": key } : {}) }, body: JSON.stringify(body) }), { params: Promise.resolve(params) });
      return { status: answer.status, body: await answer.json() };
    });
    const count = async (table: string, where = "true", args: unknown[] = []) => (await rows(`select count(*)::int as n from "${table}" where "tenantId" = $1 and ${where}`, [tenantId, ...args]))[0].n as number;

    // --- The creates: two presses at the same moment, one more later, and a new key for a deliberate second one ---
    const twice = async (label: string, handler: Handler, body: unknown, made: () => Promise<number>, params: Record<string, string> = {}) => {
      const before = await made(), key = randomUUID();
      const both = await Promise.all([post(handler, body, key, asha, params), post(handler, body, key, asha, params)]);
      const first = both.find((one) => one.status < 300);
      assert.ok(first, `${label}: ${JSON.stringify(both)}`);
      const second = both.find((one) => one !== first)!;
      ok(second.status === first.status || (second.status === 409 && second.body.errorCode === "STILL_WORKING"), `${label}: the second press waits or has the same answer: ${JSON.stringify(second)}`);
      same([await post(handler, body, key, asha, params), (await made()) - before], [first, 1], `${label}: later the same answer, and one record`);
      const again = await post(handler, body, randomUUID(), asha, params);
      same([again.status, (await made()) - before], [first.status, 2], `${label}: a new key makes a second one`);
      return { key, first: first.body };
    };
    await twice("opportunity", opportunities, { leadId: lead, opportunityTypeId: kind.opportunityType, stageId: kind.stages[0], title: "MBA" }, () => count("Opportunity"));
    await twice("task", tasks, { title: "Call back", leadId: lead }, () => count("Task"));
    await twice("activity", activities, { typeId: kind.activityType, leadId: lead, notes: "Spoke about fees" }, () => count("Activity", `notes = 'Spoke about fees'`));
    const note = await twice("note", notes, { entityType: "LEAD", entityId: lead, content: "Prefers the evening" }, () => count("Note"));
    const made = await twice("case", cases, { subject: "Refund", description: "Paid twice" }, () => count("Case"));
    await twice("case comment", caseComments, { body: "Looking into it" }, () => count("CaseComment"), { id: made.first.id });
    await twice("email", messages, { channel: "EMAIL", recipient: "nila@check.invalid", entityType: "LEAD", entityId: lead, subject: "Hello", body: "Welcome" }, () => count("CommunicationOutbox"));
    await as(asha, async () => {
      await upsertGamificationSettingsForTenant(admin, { redemptionCatalog: [{ key: "perk", name: "Day off", pointsCost: 40, rewardType: "INTERNAL_PERK" }] } as any);
      await writeGamificationPointsLedgerEntry(admin, { userId: asha.id, points: 200, entryType: "EARNED" } as any);
    });
    await twice("points", redemptions, { redemptionType: "INTERNAL_PERK", rewardName: "Day off", catalogItemKey: "perk" }, () => count("GamificationRedemption"));

    // --- Whose answer it is ---
    const notesBefore = await count("Note"), noteBody = { entityType: "LEAD", entityId: lead, content: "Prefers the evening" };
    const his = await post(notes, noteBody, note.key, ravi);
    same([his.body.id === note.first.id, (await count("Note")) - notesBefore], [false, 1], "the same key from somebody else is their own create");
    same((await post(notes, { ...noteBody, content: "Something else" }, note.key)).status, 409, "the key with other content is refused");
    await q(`update "Role" set permissions = $2 where id = $1`, [asha.roleId, { recordAccess: "ALL", modules: { admin: "full" }, changed: true }]);
    const fewer = await post(notes, noteBody, note.key);
    same([fewer.status, fewer.body, JSON.stringify(note.first).includes("evening")], [200, { id: note.first.id }, true], "after a change of their rights only the id comes back");
    await q(`update "Role" set permissions = $2 where id = $1`, [asha.roleId, { recordAccess: "ALL", modules: { admin: "full" } }]);

    // --- The same number within 10 seconds ---
    process.env.APP_URL = "https://crm.smoke.invalid";
    const realLookup = dnsPromises.lookup;
    dnsPromises.lookup = (hostname: string, options?: unknown) => (String(hostname).endsWith(".smoke.example") ? Promise.resolve([{ address: "93.184.215.14", family: 4 }]) : realLookup(hostname, options));
    let dialled = 0, phone: "WORKS" | "REFUSES" | "SILENT" | "ODD_ID" = "WORKS";
    setTelephonyTransportForTests(async () => {
      dialled += 1;
      await new Promise((next) => setTimeout(next, 100));
      if (phone === "SILENT") throw new Error("The request took too long");
      return { status: 200, ok: true, headers: new Headers(), text: phone === "WORKS" ? "success" : phone === "ODD_ID" ? '{"status":"success","id":"a\\u0000b"}' : "busy", truncated: false } as any;
    });
    await as(asha, () => saveTelephonySettingsForTenant(admin, { provider: "custom", customProviderName: "Stand-in", isActive: true, clickToCallUrl: "https://dialer.smoke.example/api/call", clickToCallMethod: "POST", clickToCallRequestType: "FORM", clickToCallTemplate: "to={{lead.phone.national}}", clickToCallResponseKeyword: "success", clickToCallResponseCallIdPath: "id", outboundCallerId: "8045000000", callingQuietHours: { enabled: false } }));
    const call = (body: object = { leadId: lead }, who = asha) => post(clickToCall, body, randomUUID(), who);
    const calls = () => count("TelephonyCallLog"), later = (seconds: number) => q(`update "RequestIdempotencyKey" set "createdAt" = "createdAt" - make_interval(secs => $2) where "tenantId" = $1 and source like 'call:%'`, [tenantId, seconds]);
    const STOPPED = "You called this number a moment ago. Wait 10 seconds, then try again.", STARTING = "A call to this number is being started. Wait a minute, then try again.";

    const five = await Promise.all([call(), call(), call(), call(), call()]);
    same([five.filter((one) => one.status === 200 && one.body.success).length, five.filter((one) => one.status === 409 && [STARTING, STOPPED].includes(one.body.message)).length, dialled, await calls()], [1, 4, 1, 1], "five presses at the same moment, each with its own key: one call, one log line");
    same([(await call({ phoneNumber: "098111 00001" })).body.message, dialled], [STOPPED, 1], "also when the number is typed, and written another way");
    same([(await call({ leadId: other })).body.success, (await call({ leadId: lead }, ravi)).body.success, dialled], [true, true, 3], "another number and another person aren't stopped");
    await later(8); same((await call()).status, 409, "still stopped after eight seconds");
    await later(3); same([(await call()).body.success, dialled], [true, 4], "free after ten");
    await later(11); phone = "REFUSES";
    same([(await call()).body.success, (await call()).body.success, dialled], [false, false, 6], "a call the phone system refused may be tried again at once");
    phone = "SILENT"; same([(await call()).body.success, (await call()).status, dialled], [false, 409, 7], "one without an answer may be ringing: that waits");
    phone = "WORKS"; await as(asha, async () => same([(await buildClickToCallPayloadForTenant(admin, { leadId: lead }, { automatic: true })).success, dialled], [true, 8], "a call the CRM starts by itself isn't stopped"));
    await later(11);
    const key = randomUUID(), started = await post(clickToCall, { leadId: lead }, key);
    same([started.body.success, (await post(clickToCall, { leadId: lead }, key)).body.message, dialled], [true, STOPPED, 9], "the same press sent again at once is told that the number was just called");
    await later(11);
    same([(await post(clickToCall, { leadId: lead }, key)).body.success, dialled], [true, 10], "and some time later it is a call, never an old answer");
    // The phone system took the call, and then something fails here.
    await later(11); phone = "ODD_ID";
    await call();
    same([(await rows(`select "responseSnapshot"->>'state' as state from "RequestIdempotencyKey" where "tenantId" = $1 and source = $2 order by "createdAt" desc limit 1`, [tenantId, `call:${asha.id}`]))[0].state, dialled], ["PLACED", 11], "a fault after the call was placed doesn't leave it as being started");
    phone = "WORKS";
    // A call sent by another system, with a person the CRM doesn't know.
    const sent = async (agentId: unknown) => (await as(asha, () => createTelephonyCallLogForTenant(admin, { fromNumber: "+919811100001", agentId }))).agentId;
    same([await sent("agent-4711"), await sent(ravi.id), await sent(undefined)], [null, ravi.id, admin.id], "a logged call keeps a person of this workspace, and nobody for an unknown one");

    // --- A public form sent twice ---
    const QUESTIONS = [{ id: "name", type: "TEXT", label: "Name", mapping: "lead.name" }, { id: "email", type: "EMAIL", label: "Email", mapping: "lead.email" }, { id: "course", type: "TEXT", label: "Course", mapping: "opportunity.title", sourceModule: "opportunity" }];
    const form = async (config: object = {}) => as(asha, async () => { const made: any = await createFormForTenant(admin, { name: "Enquiry" }); await updateFormForTenant(admin, made.id, { config: { fields: QUESTIONS, duplicateAction: "CREATE", ...config } }); return made.id as string; });
    const enquiry = await form(), nila = { "lead.name": "Nila New", "lead.email": "nila.new@check.invalid", "opportunity.title": "BBA" };
    const submit = async (id: string, answers: object, from: { ip?: string; session?: string } = {}): Promise<Answer> => {
      const body = { ...answers, _metadata: { url: "https://crm.smoke.invalid/f/x", timestamp: new Date().toISOString(), ...(from.session ? { session: from.session } : {}) } };
      const answer = await (publicForm as Handler)(new Request("http://localhost:3000/api/public/forms/x/submit", { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": from.ip ?? "203.0.113.9" }, body: JSON.stringify(body) }), { params: Promise.resolve({ identifier: id }) });
      return { status: answer.status, body: await answer.json() };
    };
    const entries = (id: string) => count("FormSubmission", `"formId" = $2`, [id]), leadsOf = (email: string) => count("Lead", "lower(email) = $2", [email]);
    const pressed = await Promise.all([1, 2, 3, 4, 5].map(() => submit(enquiry, nila)));
    same([pressed, pressed[0].status, pressed[0].body.success, await entries(enquiry), await leadsOf("nila.new@check.invalid")], [pressed.map(() => pressed[0]), 200, true, 1, 1], "five at the same moment: the same thank-you, one entry, one lead");
    same([await submit(enquiry, nila), await entries(enquiry), await count("Opportunity", "title = 'BBA'")], [pressed[0], 1, 1], "and a little later, with one opportunity");
    const page = randomUUID(); await submit(enquiry, { ...nila, "lead.name": "From a page" }, { ip: "198.51.100.1", session: page });
    await submit(enquiry, { ...nila, "lead.name": "From a page" }, { ip: "198.51.100.2", session: page }); same(await entries(enquiry), 2, "the same open page whose address has changed");
    const [second, third] = await Promise.all([submit(enquiry, { ...nila, "lead.name": "Nila's brother" }), submit(enquiry, { ...nila, "lead.name": "Nila's sister" })]);
    same([second.body.leadId !== pressed[0].body.leadId && second.body.leadId !== third.body.leadId, await entries(enquiry)], [true, 4], "different answers are different entries, also at the same moment");
    await submit(enquiry, nila, { ip: "198.51.100.3" }); same(await entries(enquiry), 5, "the same answers from somewhere else are somebody else's");
    await q(`update "RequestIdempotencyKey" set "createdAt" = "createdAt" - interval '61 seconds' where "tenantId" = $1 and source like 'form:%'`, [tenantId]);
    await submit(enquiry, nila); same(await entries(enquiry), 6, "after a minute it is a new one");
    const limited = await form({ rateLimit: 1 }); await submit(limited, nila); same((await submit(limited, nila)).status, 200, "a second press doesn't meet the visitor's limit");
    same((await submit(limited, { ...nila, "lead.name": "Another" })).status, 429, "another entry does");

    const strict = await form({ codeCheck: { mode: "ALWAYS", ways: [] } }), coded = { ...nila, "lead.email": "coded@check.invalid" };
    same((await submit(strict, coded)).status, 428, "a form with the code check asks for the code");
    const { challenge } = await as(asha, () => sendPublicFormCode(strict, { way: "EMAIL", answers: coded }, { ip: "203.0.113.9" }));
    const code = /code is (\d{6})/.exec((await rows(`select body from "CommunicationOutbox" where "tenantId" = $1 and recipient = 'coded@check.invalid' order by "createdAt" desc limit 1`, [tenantId]))[0]?.body ?? "")?.[1];
    const proven = { ...coded, [FORM_CODE_FIELD]: { challenge, code } }, both = await Promise.all([submit(strict, proven), submit(strict, proven)]);
    same([both.map((one) => one.status), both[0].body, await submit(strict, proven), await entries(strict)], [[200, 200], both[1].body, both[0], 1], "the code is used once, and the visitor sees the thank-you each time");

    // --- What is kept ---
    const kept = JSON.stringify(await rows(`select source, "idempotencyKey", "requestHash", "responseSnapshot" from "RequestIdempotencyKey" where "tenantId" = $1 and (source like 'call:%' or source like 'form:%')`, [tenantId]));
    ok(!/nila|9811100001|check\.invalid/i.test(kept), "the rows of calls and forms hold no name, number or address");
  } finally {
    setTelephonyTransportForTests(null);
    await cleanUp(tenantId);
  }
  console.log(`second-press-smoke: ${checks} checks passed`);
}

// The points ledger refuses a delete, so its trigger is skipped on the owner's connection, for this workspace only.
async function cleanUp(tenantId: string) {
  await d.withClient(d.directDatabaseUrl(), async (client: { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> }) => {
    await client.query("begin");
    await client.query("set local session_replication_role = replica");
    const tables = (await client.query(`select c.table_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE' where c.table_schema = 'public' and c.column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (const table of tables) await client.query(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]);
    await client.query(`delete from "Tenant" where id = $1`, [tenantId]);
    await client.query("commit");
  });
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
