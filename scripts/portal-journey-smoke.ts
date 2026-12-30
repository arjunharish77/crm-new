/**
 * Local-only real-database check of the way through a portal (docs/crm/modules/portals.md): fees that come before the
 * form, beside it or after it; steps that wait for a fee or another step; and "Send in when paid", which sends in by
 * itself, once, when the money is there, whoever says so and also when nobody did.
 * No gateway is ever called: every answer is made here. Two temporary workspaces, removed afterwards.
 * Run: npx tsx scripts/portal-journey-smoke.ts
 */
import { createRequire } from "module";
import { createHmac, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { newId } from "../src/lib/portals/blocks";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { removeFile, scanWaiting, uploadFile } from "../src/lib/server/portals/files";
import { forgetPortalHosts } from "../src/lib/server/portals/hosts";
import { accountPageLink } from "../src/lib/server/portals/mail";
import { submissionDetail, submissionList } from "../src/lib/server/portals/page";
import { chargesForSubmission } from "../src/lib/server/portals/payments";
import * as catalog from "../src/lib/server/portals/payments/catalog";
import * as connections from "../src/lib/server/portals/payments/connections";
import * as desk from "../src/lib/server/portals/payments/desk";
import type { GatewayCall } from "../src/lib/server/portals/payments/gateways";
import { paymentResult, receiveMessage } from "../src/lib/server/portals/payments/orders";
import * as visitor from "../src/lib/server/portals/payments/visitor";
import { siteForPortal, type AccountRow, type SiteContext } from "../src/lib/server/portals/site";
import * as staff from "../src/lib/server/portals/staff";
import * as store from "../src/lib/server/portals/store";
import { saveAnswers, sendIn, sendWaiting, sendWaitingOne, startSubmission, takeBack, withdraw } from "../src/lib/server/portals/submissions";
import { accountById } from "../src/lib/server/portals/sync";
import { remind, sweepPortals } from "../src/lib/server/portals/watch";
import { deletePrivateFile } from "../src/lib/storage/file-storage";

process.env.FILE_SCANNER = "test";
process.env.TENANT_CUSTOM_DOMAINS_ENABLED = "true";
const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const secret = () => randomUUID().replace(/-/g, "");
const PDF = () => Buffer.from(`%PDF-1.4\n% ${randomUUID()}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF`);

/** A gateway in memory that answers like Razorpay's payment links. */
const links = new Map<string, any>();
const gateway: GatewayCall = async (url, init) => {
  const say = (body: unknown, status = 200) => ({ status, ok: status < 300, text: JSON.stringify(body) }), path = new URL(url).pathname.replace("/v1", ""), body = init.body ? JSON.parse(init.body) : null;
  if (path === "/payments") return say({ items: [] });
  if (path === "/payment_links") { const link = { id: `plink_${randomUUID().slice(0, 8)}`, short_url: `https://pay.example.test/${links.size}`, amount: body.amount, currency: body.currency, reference_id: body.reference_id, status: "created", amount_paid: 0, payments: [] as any[] }; links.set(link.id, link); return say(link); }
  const [, kind, id, what] = path.split("/"), link = links.get(id);
  if (kind === "payment_links" && link) { if (what === "cancel" && link.status === "created") link.status = "cancelled"; return say(link); }
  return say({}, 404);
};

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg"), direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, code: string | null, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => { assert.match(String(error?.message), pattern, label); if (code) assert.equal(error?.code, code, label); return true; }, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `pj.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: `Aa1!${secret()}` });
  const one = await workspace("Portal journey"), two = await workspace("Portal journey other"), { tenantId } = one, both = [one, two];
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  connections.useGatewayTransport(gateway);
  try {
    for (const { tenantId: id } of both) for (const key of ["PORTALS", "PRODUCT_CATALOG"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), id, key]);
    const as = async <T>(who: { tenantId: string; userId: string }, work: (user: any) => Promise<T>): Promise<T> => { const [{ roleId }] = await q(`select "roleId" from "User" where id = $1`, [who.userId]); return runWithTenantContext({ tenantId: who.tenantId, userId: who.userId, roleId }, async () => work(await getCurrentUserById(who.userId))); };
    const inside = <T>(work: () => Promise<T>, tenant = tenantId) => runWithTenantContext({ tenantId: tenant, userId: null, roleId: null }, work);

    /** A portal with a small form, programmes, and a connected address on live and on staging. */
    async function portal(who: { tenantId: string; userId: string }, programmes: string[]) {
      const group = randomUUID(), university = randomUUID(), ids: Record<string, string> = {}, intakes: Record<string, string> = {};
      await q('insert into "ProductCatalog" (id,"tenantId",name) values ($1,$2,$3)', [group, who.tenantId, "Catalogue"]);
      await q('insert into "University" (id,"tenantId","catalogId",name) values ($1,$2,$3,$4)', [university, who.tenantId, group, "City University"]);
      for (const name of programmes) {
        ids[name] = randomUUID();
        await q('insert into "Program" (id,"tenantId","universityId",name,"durationMonths") values ($1,$2,$3,$4,36)', [ids[name], who.tenantId, university, name]);
        await q('insert into "ApplicationStage" (id,"tenantId","programId",name,"order") values ($1,$2,$3,$4,1)', [randomUUID(), who.tenantId, ids[name], "New"]);
        for (const intake of ["July", "January"]) { intakes[`${name} ${intake}`] = randomUUID(); await q('insert into "Intake" (id,"tenantId","programId",name,"applicationDeadline") values ($1,$2,$3,$4,current_date + 30)', [intakes[`${name} ${intake}`], who.tenantId, ids[name], intake]); }
      }
      const { id } = await as(who, (user) => store.createPortal(user, { name: "Apply here", packKey: "education" }));
      return { id, programmes: ids, intakes };
    }
    const field = (key: string, type: string, label: string, rest: object = {}) => ({ id: newId(), key, type, label, required: true, width: "full", ...rest });
    const write = async (who: { tenantId: string; userId: string }, portalId: string, later: object = {}) => as(who, async (user) => {
      const now = await store.getPortal(user, portalId), document = structuredClone(now.portal.draft) as any;
      document.pages.find((page: any) => page.path === "privacy").sections = [{ id: newId(), type: "section", props: { width: "narrow" }, children: [{ id: newId(), type: "text", props: { html: "<p>We keep what you send for two years.</p>" } }] }];
      const main = document.forms.find((form: any) => form.purpose === "SUBMISSION");
      main.steps = [
        { id: "choice", title: "Programme", fields: [field("programme", "programme", "Programme", { mapTo: "application.programId" }), field("intake", "intake", "Intake", { required: false, mapTo: "application.intakeId" })] },
        { id: "about", title: "About you", fields: [field("firstName", "text", "First name", { mapTo: "lead.firstName" }), field("reason", "text", "Why this programme?")] },
        { id: "papers", title: "Documents", fields: [field("marks", "file", "Mark sheet", { accept: ["pdf"] })] },
        { id: "wishes", title: "Your wishes", fields: [field("seat", "text", "Which seat?")], opens: { steps: ["about"], ...later } },
      ];
      await store.saveDraft(user, portalId, { document, baseRevision: now.portal.draftRevision });
    });
    const publish = async (who: { tenantId: string; userId: string }, portalId: string) => { for (const to of ["LIVE", "STAGING"]) await as(who, (user) => store.publishPortal(user, portalId, { to })); };
    const connect = async (tenant: string, portalId: string) => { for (const environment of ["LIVE", "STAGING"]) await q(`insert into "PortalDomain" (id, "tenantId", "portalId", environment, hostname, token, status, "isMain", "checkedAt") values ($1, $2, $3, $4, $5, $6, 'CONNECTED', true, now())`, [randomUUID(), tenant, portalId, environment, `${environment.toLowerCase()}-${portalId.slice(0, 8)}.example.test`, secret()]); forgetPortalHosts(); };

    const NAMES = ["Needed", "First", "Beside", "Free"], { id: portalId, programmes, intakes } = await portal(one, NAMES), there = await portal(two, ["Needed"]);

    // ---- The one choice for each fee
    const fee = (name: string, programme: string, values: object, who = one, at = portalId, ids = programmes) => as(who, (user) => catalog.createFee(user, { portalId: at, kind: "APPLICATION", name, amountMinor: 10_000, subjects: programme ? { programId: [ids[programme]] } : {}, ...values }));
    const needed = await fee("Application fee", "Needed", { dueWhen: "BEFORE_SUBMIT", neededToSubmit: true });
    const first = await fee("Registration fee", "First", { dueWhen: "BEFORE_START", neededToSubmit: false });
    const beside = await fee("Seat fee", "Beside", { dueWhen: "BEFORE_SUBMIT", neededToSubmit: false });
    const after = await fee("Admission fee", "", { dueWhen: "AFTER_SUBMIT", neededToSubmit: false });
    await fee("Application fee", "Needed", { dueWhen: "BEFORE_SUBMIT", neededToSubmit: true }, two, there.id, there.programmes);
    equal((await q(`select "dueWhen", "neededToSubmit" from "PortalFee" where id = $1`, [first.id]))[0], { dueWhen: "BEFORE_START", neededToSubmit: true }, "a fee before the form is always needed");
    await refused(q(`update "PortalFee" set "neededToSubmit" = true where id = $1`, [after.id]), null, /PortalFee_needed_check/, "a fee after sending in never is");

    // ---- What may be published
    const problems = async (opens: object) => { await write(one, portalId, opens); return (await as(one, (user) => store.draftProblems(user, portalId))).problems.filter((problem) => problem.level === "stop").map((problem) => problem.code); };
    equal([await problems({ feeIds: [after.id] }), await problems({ feeIds: ["gone"] }), await problems({ steps: ["wishes"] })], [["WAITS_FEE_LATE"], ["WAITS_FEE"], ["WAITS_CIRCLE"]], "a step can't wait for a late fee, one that is gone, or itself");
    await refused(as(one, (user) => store.publishPortal(user, portalId, { to: "LIVE" })), null, /./, "and it isn't published like that");
    equal(await problems({ feeIds: [beside.id] }), [], "a fee beside the form is fine");
    await publish(one, portalId); await connect(tenantId, portalId);
    await write(two, there.id); await publish(two, there.id); await connect(two.tenantId, there.id);

    // ---- People
    const live = (await inside(() => siteForPortal(tenantId, portalId, false)))!, staging = (await inside(() => siteForPortal(tenantId, portalId, true)))!, foreign = (await inside(() => siteForPortal(two.tenantId, there.id, false), two.tenantId))!;
    type Who = { site: SiteContext; account: AccountRow };
    const person = async (name: string, site = live): Promise<Who> => { const id = randomUUID(); await q(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", name, email, phone, "emailVerifiedAt") values ($1, $2, $3, $4, $5, $6, '+919000000001', now())`, [id, site.tenantId, site.portalId, site.isTest, name, `${id.slice(0, 8)}@smoke.invalid`]); return { site, account: (await inside(() => accountById(site.tenantId, id), site.tenantId))! }; };
    const begin = async (who: Who, programme: string, intake?: string, ids = programmes) => (await inside(() => startSubmission(who.site, who.account, { programId: ids[programme], intakeId: intake ? intakes[`${programme} ${intake}`] : null, requestKey: randomUUID() }), who.site.tenantId)).id;
    const see = (who: Who, id: string) => inside(() => submissionDetail(who.site, who.account, id), who.site.tenantId);
    const save = async (who: Who, id: string, answers: object, more: object = {}) => { const now = await see(who, id); return inside(() => saveAnswers(who.site, who.account, id, { answers: { ...now.answers, ...answers }, revision: now.revision, ...more }), who.site.tenantId); };
    const upload = (who: Who, id: string, fieldKey = "marks") => inside(() => uploadFile(who.site, who.account, id, { fieldKey, requestKey: randomUUID(), fileName: "marks.pdf", bytes: PDF() }), who.site.tenantId);
    const send = async (who: Who, id: string, more: object = {}) => { const now = await see(who, id); return inside(() => sendIn(who.site, who.account, id, { revision: now.revision, declaration: true, ...more }, "10.0.0.1"), who.site.tenantId); };
    const remove = async (who: Who, id: string) => { const paper = (await see(who, id)).documents.find((entry) => entry.key === "marks")!; return inside(() => removeFile(who.site, who.account, id, paper.files[0].id), who.site.tenantId); };
    const fill = async (who: Who, id: string) => { await save(who, id, { reason: "It fits" }); await save(who, id, { seat: "Window" }); await upload(who, id); await inside(() => scanWaiting(), who.site.tenantId); };
    const charge = async (id: string, name: string, tenant = tenantId) => (await inside(() => chargesForSubmission(null, tenant, id), tenant)).find((entry) => entry.name === name)!;
    const cash = async (id: string, name: string, who = one) => { const owed = await charge(id, name, who.tenantId); await as(who, (user) => desk.recordOffline(user, owed.id, { amountMinor: owed.payableMinor - owed.paidMinor, method: "CASH", requestKey: randomUUID() })); };
    const row = async (id: string) => (await q(`select status, "submittedAt" is not null as sent, waiting is not null as waits, "backNote" as note, progress, "openSections" as open from "PortalSubmission" where id = $1`, [id]))[0];
    const events = async (id: string, kind: string) => (await q(`select count(*)::int as n from "PortalSubmissionEvent" where "submissionId" = $1 and kind = $2`, [id, kind]))[0].n as number;
    // What follows the money is done a moment after the answer to whoever brought it.
    const settled = async (id: string, status: string) => { for (let round = 0; round < 60 && (await row(id)).status !== status; round += 1) await new Promise((done) => setTimeout(done, 100)); return (await row(id)).status as string; };

    // ---- A fee before the form
    const asha = await person("Asha Demo"), early = await begin(asha, "First", "July");
    let seen = await see(asha, early);
    equal([seen.canEdit, seen.openSections, seen.feeFirst, seen.canChooseAgain, seen.cards.map((card) => [card.kind, card.state])], [false, [], "Opens after you pay the registration fee.", true, [["PAYMENT", "TODO"], ["FORM", "WAITING"], ["DOCUMENTS", "WAITING"]]], "it is there with what was chosen, and closed");
    await refused(save(asha, early, { reason: "Too early" }), "FEE_FIRST", /after you pay the registration fee/, "nothing is saved before the fee");
    await refused(upload(asha, early), "FEE_FIRST", /after you pay/, "no file is taken");
    await refused(send(asha, early, { whenPaid: true }), "FEE_FIRST", /after you pay/, "and it can't be sent in");
    await save(asha, early, { reason: "Too early", intake: intakes["First January"] });
    seen = await see(asha, early);
    equal([seen.subject.intakeId, seen.answers.reason, !!seen.feeFirst], [intakes["First January"], undefined, true], "another intake may be chosen, and nothing else comes with it");
    await cash(early, "Registration fee");
    seen = await see(asha, early);
    equal([seen.canEdit, seen.feeFirst, (await save(asha, early, { reason: "Now" })).answers.reason], [true, null, "Now"], "once it is paid the form is open");

    const vikram = await person("Vikram Demo"), given = await begin(vikram, "First");
    await as(one, async (user) => desk.waiveCharge(user, (await charge(given, "Registration fee")).id, { note: "Scholar" }));
    equal((await see(vikram, given)).canEdit, true, "a waived fee opens it as well");
    const meera = await person("Meera Demo"), free = await begin(meera, "First"), { id: discountId } = await as(one, (user) => catalog.createDiscount(user, { portalId, kind: "DISCOUNT", name: "All of it", percentBp: 10_000, amountMinor: null }));
    await as(one, async (user) => desk.discountCharge(user, (await charge(free, "Registration fee")).id, { discountId }));
    equal((await see(meera, free)).canEdit, true, "and so does one that a discount brought to nothing");

    // ---- A fee that comes with another choice inside the form
    const intakeFee = await fee("January fee", "", { dueWhen: "BEFORE_START", subjects: { intakeId: [intakes["Free January"]] } }), dev = await person("Dev Demo"), switched = await begin(dev, "Free", "July");
    await save(dev, switched, { reason: "Typed already" });
    equal((await save(dev, switched, { intake: intakes["Free January"] })).changed, true, "another intake is another subject");
    seen = await see(dev, switched);
    equal([seen.feeFirst, seen.canEdit, seen.answers.reason], ["Opens after you pay the January fee.", false, "Typed already"], "its fee closes the form, and what was typed stays");
    await refused(save(dev, switched, { reason: "Changed" }), "FEE_FIRST", /January fee/, "which can't be changed now");
    await save(dev, switched, { intake: intakes["Free July"] });
    seen = await see(dev, switched);
    equal([seen.feeFirst, seen.canEdit, seen.answers.reason], [null, true, "Typed already"], "going back to the first choice opens it again: no dead end");
    await as(one, (user) => catalog.deleteFee(user, intakeFee.id));

    // ---- Steps that wait, and a payment beside the form
    const ravi = await person("Ravi Demo"), parallel = await begin(ravi, "Beside");
    await refused(save(ravi, parallel, { seat: "Aisle" }, { stepId: "wishes", done: true }), "STEP_CLOSED", /after you pay the seat fee and finish "About you"/, "a step that waits isn't saved");
    await save(ravi, parallel, { seat: "Aisle" });
    equal((await see(ravi, parallel)).answers.seat, undefined, "nor is its answer taken on the way");
    equal((await see(ravi, parallel)).documents.map((paper) => [paper.key, paper.canUpload, paper.waits]), [["marks", true, null]], "a file of an open step can be sent without going through the form");
    await refused(send(ravi, parallel, { whenPaid: true }), "STEP_CLOSED", /Opens after you pay the seat fee/, "it can't be sent in past a step that waits");
    await Promise.all([save(ravi, parallel, { reason: "Both at once" }), cash(parallel, "Seat fee"), upload(ravi, parallel)]);
    await inside(() => scanWaiting());
    seen = await see(ravi, parallel);
    equal([seen.answers.reason, seen.unpaidFees, seen.cards.map((card) => card.state), seen.send?.state], ["Both at once", [], ["TODO", "DONE", "DONE"], "MISSING"], "saving, paying and uploading at once: all of it counts");
    await save(ravi, parallel, { seat: "Aisle" }, { stepId: "wishes", done: true });
    equal((await see(ravi, parallel)).send, { state: "READY", missing: [] }, "the step is open now, and it can go in");
    equal((await row(parallel)).progress, 100, "all of it is filled in");
    await remove(ravi, parallel);
    equal([(await row(parallel)).progress < 100, (await see(ravi, parallel)).send?.state], [true, "MISSING"], "without the file it isn't");
    await upload(ravi, parallel); await inside(() => scanWaiting(), ravi.site.tenantId);
    equal((await row(parallel)).progress, 100, "a file sent beside the form counts at once");
    equal(await send(ravi, parallel), { status: "SUBMITTED" }, "a fee that isn't needed never held it");
    equal((await charge(parallel, "Admission fee")).state, "DUE", "the fee after sending in comes with that");
    const plain = await begin(await person("Lena Demo"), "Free");
    equal((await inside(() => chargesForSubmission(null, tenantId, plain))).length, 0, "nobody is asked for a fee of another programme");
    const sita = await person("Sita Demo"), open = await begin(sita, "Free");
    await save(sita, open, { reason: "First this" }); await save(sita, open, { seat: "Window" });
    equal((await see(sita, open)).answers.seat, "Window", "and a step doesn't wait for a fee somebody doesn't have");

    // ---- "Send in when paid": by the gateway, told several times
    const keys = { keyId: ["rzp", "live", secret()].join("_"), keySecret: secret(), webhookSecret: secret() }, connected = await as(one, (user) => connections.createConnection(user, { provider: "RAZORPAY", name: "Main", mode: "LIVE", keys }));
    const token = (await q(`select "webhookToken" as token from "PortalPaymentConnection" where id = $1`, [connected.id]))[0].token as string;
    const notice = (link: any) => { const raw = Buffer.from(JSON.stringify({ event: "payment_link.paid", payload: { payment_link: { entity: { ...link, payments: undefined } }, payment: { entity: { id: link.payments[0].payment_id, method: "upi", status: "captured", amount: link.amount_paid, currency: link.currency } } } })); return receiveMessage("RAZORPAY", token, raw, new Headers({ "x-razorpay-signature": createHmac("sha256", keys.webhookSecret).update(raw).digest("hex") })); };
    const online = await begin(asha, "Needed", "July");
    equal((await see(asha, online)).send?.state, "MISSING", "something is missing at first");
    await refused(send(asha, online, { whenPaid: true }), "INCOMPLETE", /missing/, "it has to be complete");
    await fill(asha, online);
    equal((await see(asha, online)).send, { state: "WHEN_PAID", missing: [{ kind: "PAYMENT", text: "Pay ₹100: Application fee" }] }, "then only the payment is missing");
    await refused(send(asha, online), "FEE_DUE", /Pay the application fee first/, "sending in still needs the fee");
    await refused(send(asha, online, { whenPaid: true, declaration: false }), "DECLARATION", /declaration/, "and the declaration");
    equal(await send(asha, online, { whenPaid: true }), { status: "WAITING_PAYMENT" }, "it waits for the payment");
    equal(await send(asha, online, { whenPaid: true }), { status: "WAITING_PAYMENT" }, "pressing twice changes nothing");
    equal([await events(online, "WAITING_PAYMENT"), (await q(`select count(*)::int as n from "PortalConsent" where "submissionId" = $1 and kind = 'DECLARATION'`, [online]))[0].n], [1, 1], "noted once, with the declaration of that moment");
    await refused(save(asha, online, { reason: "Later" }), "LOCKED", /waits for the payment/, "the answers are locked");
    await refused(upload(asha, online), "LOCKED", /waits for the payment/, "and so are the files");
    await refused(remove(asha, online), "LOCKED", /waits for the payment/, "one that is there can't be taken away either");
    seen = await see(asha, online);
    equal([seen.state, seen.status.label, seen.send?.state, seen.canTakeBack, seen.cards.map((card) => card.state)], ["WAITING_PAYMENT", "Waiting for your payment", "WAITING", true, ["DONE", "DONE", "TODO"]], "and the person sees why");
    equal(await inside(() => sendWaiting(tenantId)), 0, "nothing goes in before the money");
    const start = await inside(async () => visitor.payCharge(asha, (await charge(online, "Application fee")).id, {}));
    const page = links.get((await q(`select "gatewayOrderId" as id from "PortalPayment" where reference = $1`, [start.reference]))[0].id);
    Object.assign(page, { status: "paid", amount_paid: page.amount, payments: [{ payment_id: `pay_${randomUUID().slice(0, 8)}`, method: "upi", status: "captured" }] });
    await Promise.all([notice(page), notice(page), inside(() => paymentResult(live, start.reference)), notice(page), inside(() => sendWaiting(tenantId))]);
    equal(await settled(online, "SUBMITTED"), "SUBMITTED", "paid: it is sent in by itself");
    await Promise.all([notice(page), inside(() => sendWaitingOne(tenantId, online)), inside(() => sendWaiting())]);
    await new Promise((done) => setTimeout(done, 500));
    const counted = async (id: string) => [await events(id, "SUBMITTED"), (await q(`select count(*)::int as n from "PortalCharge" where "submissionId" = $1 and "feeId" = $2`, [id, after.id]))[0].n, (await q(`select count(*)::int as n from "Notification" where "tenantId" = $1 and title = $2`, [tenantId, `New: application no. ${(await q(`select number from "PortalSubmission" where id = $1`, [id]))[0].number}`]))[0].n];
    // Staff hear of it just after it went in, so for up to five seconds it is waited for; a second one would be counted too.
    const count = async (id: string) => { let now = await counted(id); for (let round = 0; round < 50 && now[2] === 0; round += 1) { await new Promise((done) => setTimeout(done, 100)); now = await counted(id); } return now; };
    equal([await count(online), await row(online)], [[1, 1, 1], { status: "SUBMITTED", sent: true, waits: false, note: null, progress: 100, open: [] }], "once: one event, one set of later fees, one piece of news, however often the bank says it");
    equal((await q(`select "applicationId" is not null as made, "syncStatus" as sync from "PortalSubmission" where id = $1`, [online]))[0], { made: true, sync: "DONE" }, "and it is in the CRM");

    // ---- By staff, by a waiver, and one that was missed
    const complete = async (name: string, programme = "Needed") => { const who = await person(name), id = await begin(who, programme); await fill(who, id); equal(await send(who, id, { whenPaid: true }), { status: "WAITING_PAYMENT" }, `${name} waits`); return { who, id }; };
    const offline = await complete("Kiran Demo"); await cash(offline.id, "Application fee");
    equal([await settled(offline.id, "SUBMITTED"), await count(offline.id)], ["SUBMITTED", [1, 1, 1]], "cash taken by staff sends it in");
    const waived = await complete("Noor Demo"); await as(one, async (user) => desk.waiveCharge(user, (await charge(waived.id, "Application fee")).id, { note: "Scholar" }));
    equal([await settled(waived.id, "SUBMITTED"), await count(waived.id)], ["SUBMITTED", [1, 1, 1]], "so does a waiver");
    const missed = await complete("Tara Demo");
    // The money is there, but whoever counted it stopped before it could be sent in.
    await q(`update "PortalCharge" set status = 'PAID', "paidMinor" = "payableMinor" where id = $1`, [(await charge(missed.id, "Application fee")).id]);
    equal((await row(missed.id)).status, "WAITING_PAYMENT", "nobody noticed");
    await sweepPortals();
    equal([(await row(missed.id)).status, await count(missed.id)], ["SUBMITTED", [1, 1, 1]], "the worker's round picks it up");

    // ---- Change my answers
    const undecided = await complete("Uma Demo");
    await refused(inside(() => takeBack(live, ravi.account, undecided.id)), null, /./, "nobody takes back somebody else's");
    equal(await inside(() => takeBack(live, undecided.who.account, undecided.id)), { status: "IN_PROGRESS" }, "it is taken back");
    await cash(undecided.id, "Application fee"); await new Promise((done) => setTimeout(done, 400));
    equal([(await row(undecided.id)).status, (await row(undecided.id)).waits], ["IN_PROGRESS", false], "paid after that, it isn't sent in behind their back");
    await save(undecided.who, undecided.id, { reason: "Better words" });
    await refused(send(undecided.who, undecided.id, { declaration: false }), "DECLARATION", /declaration/, "the declaration is asked for again");
    equal(await send(undecided.who, undecided.id), { status: "SUBMITTED" }, "and it goes in with the new answers");
    const gone = await complete("Zoya Demo"); await inside(() => withdraw(live, gone.who.account, gone.id)); await inside(() => sendWaiting());
    equal(await row(gone.id).then(({ status, waits }) => [status, waits]), ["WITHDRAWN", false], "a withdrawn one stays withdrawn");

    // ---- Opened again by staff, with a fee: back to just what was asked for
    const again = offline; await q(`insert into "PortalCharge" (id, "tenantId", "portalId", "submissionId", "accountId", "feeId", part, name, kind, "amountMinor", "payableMinor", currency, "neededToSubmit", "isTest") select $1, "tenantId", "portalId", "submissionId", "accountId", "feeId", 9, 'Late fee', kind, 5000, 5000, currency, true, "isTest" from "PortalCharge" where id = $2`, [randomUUID(), (await charge(again.id, "Application fee")).id]);
    await as(one, (user) => staff.reopenSubmission(user, again.id, { sections: ["about"], note: "Say more" }));
    await save(again.who, again.id, { reason: "More words" });
    equal([await send(again.who, again.id, { whenPaid: true }), await inside(() => takeBack(live, again.who.account, again.id)), (await row(again.id)).open], [{ status: "WAITING_PAYMENT" }, { status: "REOPENED" }, ["about"]], "taken back, only the reopened part is open");
    await send(again.who, again.id, { whenPaid: true }); await cash(again.id, "Late fee");
    equal([await settled(again.id, "SUBMITTED"), await events(again.id, "SUBMITTED_AGAIN")], ["SUBMITTED", 1], "and it goes in again once");

    // ---- The programme closed in the meantime
    const closed = await complete("Omar Demo"), programmeOpen = (isActive: boolean) => q(`update "Program" set "isActive" = $2 where id = $1`, [programmes.Needed, isActive]);
    await programmeOpen(false); await cash(closed.id, "Application fee");
    equal(await settled(closed.id, "IN_PROGRESS"), "IN_PROGRESS", "it isn't sent in, and not lost");
    await new Promise((done) => setTimeout(done, 400));
    seen = await see(closed.who, closed.id);
    equal([/programme/i.test(seen.backNote ?? ""), seen.canEdit, seen.answers.reason, await events(closed.id, "SENT_BACK"), await events(closed.id, "SUBMITTED")], [true, true, "It fits", 1, 0], "the person sees why, with everything kept");
    equal((await q(`select count(*)::int as n from "Notification" where "tenantId" = $1 and title like 'Paid, but not sent in%'`, [tenantId]))[0].n, 1, "and staff hear of it once");
    const tasks = async (id: string) => q(`select title, "ownerId", priority, metadata ->> 'source' as source from "Task" where "tenantId" = $1 and metadata ->> 'submissionId' = $2`, [tenantId, id]);
    equal(await tasks(closed.id), [{ title: "Paid, but the programme is closed: refund or move to another programme", ownerId: (await q(`select l."ownerId" from "PortalSubmission" s join "Lead" l on l.id = s."leadId" where s.id = $1`, [closed.id]))[0].ownerId ?? one.userId, priority: "HIGH", source: "PORTAL_CLOSED" }], "and somebody has the task to give the money back or move them");
    await inside(() => sendWaiting()); equal([await events(closed.id, "SENT_BACK"), (await tasks(closed.id)).length], [1, 1], "the next round leaves it alone");
    await programmeOpen(true);
    equal([await send(closed.who, closed.id), (await row(closed.id)).note], [{ status: "SUBMITTED" }, null], "when it is open again it goes in, without paying twice");

    // ---- Required papers of the checklist first, when the portal wants that
    const item = randomUUID(), settingsOf = async (papersFirst: boolean) => { await as(one, async (user) => { const now = (await store.getPortal(user, portalId)).portal.settings as any; await store.changePortal(user, portalId, { settings: { ...now, pack: { ...now.pack, papersFirst } } }); }); return (await inside(() => siteForPortal(tenantId, portalId, false)))!; };
    await q('insert into "ApplicationChecklist" (id,"tenantId","programId",name) values ($1,$2,$3,$4)', [item, tenantId, programmes.Free, "Transfer certificate"]);
    const loose = await person("Lata Demo"), without = await begin(loose, "Free"); await fill(loose, without);
    equal([(await see(loose, without)).send?.state, await send(loose, without)], ["READY", { status: "SUBMITTED" }], "off: a paper of the checklist can follow");
    const strict = await settingsOf(true), gita = await person("Gita Demo", strict), strictForm = await begin(gita, "Free"); await fill(gita, strictForm);
    seen = await see(gita, strictForm);
    equal([seen.send?.state, seen.send?.missing.map((entry) => entry.text)], ["MISSING", ["Upload: Transfer certificate"]], "on: the page says what is missing");
    await refused(send(gita, strictForm), "PAPERS", /Upload this first, then send it in: Transfer certificate/, "and it can't be sent in without");
    equal((await row(strictForm)).status, "IN_PROGRESS", "nothing of it was sent");
    const byStaff = await person("Ila Demo", strict), helped = await begin(byStaff, "Free"); await fill(byStaff, helped);
    const helper = { site: strict, account: { ...byStaff.account, staff: { id: randomUUID(), mode: "FILL", submissionId: helped, user: await as(one, async (user) => user), name: "Demo Admin", until: new Date(Date.now() + 3_600_000) } } as unknown as AccountRow };
    equal(await send(helper, helped, { declaration: false }), { status: "WAITING_CONFIRM" }, "staff may hand it to the person without the paper");
    await refused(send(byStaff, helped), "PAPERS", /Transfer certificate/, "who then needs it to send it in");
    await upload(gita, strictForm, `doc:${item}`); await inside(() => scanWaiting());
    equal([(await see(gita, strictForm)).send?.state, await send(gita, strictForm)], ["READY", { status: "SUBMITTED" }], "with the paper it goes in");
    // Paid later: the paper has to be there at that moment too.
    await q('insert into "ApplicationChecklist" (id,"tenantId","programId",name) values ($1,$2,$3,$4)', [randomUUID(), tenantId, programmes.Beside, "Photo ID"]);
    const late = randomUUID(), hari = await person("Hari Demo", strict), paying = await begin(hari, "Needed"); await fill(hari, paying);
    equal(await send(hari, paying, { whenPaid: true }), { status: "WAITING_PAYMENT" }, "nothing is missing, so it waits for the payment");
    await q('insert into "ApplicationChecklist" (id,"tenantId","programId",name) values ($1,$2,$3,$4)', [late, tenantId, programmes.Needed, "Photo ID"]);
    await cash(paying, "Application fee"); equal(await settled(paying, "IN_PROGRESS"), "IN_PROGRESS", "a paper that is needed now sends it back");
    await new Promise((done) => setTimeout(done, 400));
    equal([/Photo ID/.test((await see(hari, paying)).backNote ?? ""), await tasks(paying)], [true, []], "it says which one, and nobody gets a refund task for that");
    await upload(hari, paying, `doc:${late}`); await inside(() => scanWaiting());
    equal(await send(hari, paying), { status: "SUBMITTED" }, "and then it goes in without paying again");
    await q('delete from "ApplicationChecklist" where id = $1', [late]).catch(() => q('update "ApplicationChecklist" set "isRequired" = false where id = $1', [late])); await settingsOf(false);

    // ---- What staff see, and reminders
    const waiting = await complete("Pia Demo"), list = await as(one, (user) => staff.listSubmissions(user, new URLSearchParams({ state: "WAITING_PAYMENT", portalId })));
    equal(((list as any).submissions as Array<{ id: string; status: string }>).map((entry) => [entry.id, entry.status]), [[waiting.id, "WAITING_PAYMENT"]], "staff find those that wait for a payment");
    await refused(as(one, (user) => staff.reopenSubmission(user, waiting.id, { sections: ["about"], note: "Say more" })), null, /waits for the payment/, "and can't ask for a change yet");
    await q(`update "PortalSubmission" set "updatedAt" = now() - interval '8 days' where id = $1`, [waiting.id]);
    await remind(true);
    equal(await events(waiting.id, "REMINDER"), 1, "somebody who forgot to pay is reminded");
    equal((await inside(() => submissionList(live, waiting.who.account))).map((entry) => [entry.state, entry.todo[0]?.kind]), [["WAITING_PAYMENT", "PAYMENT"]], "their own list says what to do");
    equal(new URL(accountPageLink(live, waiting.id)).pathname, `/my-application/${waiting.id}`, "messages lead to the page with everything");

    // ---- The test version, and another workspace
    const tester = await person("Test Demo", staging), trial = await begin(tester, "Needed"); await fill(tester, trial);
    equal(await send(tester, trial, { whenPaid: true }), { status: "WAITING_PAYMENT" }, "the test version waits as well");
    const before = (await q(`select count(*)::int as n from "Lead" where "tenantId" = $1`, [tenantId]))[0].n;
    await cash(trial, "Application fee");
    equal([await settled(trial, "SUBMITTED"), (await q(`select "applicationId" from "PortalSubmission" where id = $1`, [trial]))[0].applicationId, (await q(`select count(*)::int as n from "Lead" where "tenantId" = $1`, [tenantId]))[0].n - before, (await count(trial))[2]], ["SUBMITTED", null, 0, 0], "and goes in without a record or news for staff");
    const other = await person("Other Demo", foreign), apart = await begin(other, "Needed", undefined, there.programmes); await fill(other, apart); await send(other, apart, { whenPaid: true });
    await q(`update "PortalCharge" set status = 'PAID', "paidMinor" = "payableMinor" where "submissionId" = $1 and "neededToSubmit"`, [apart]);
    equal([await inside(() => sendWaiting(tenantId)), await inside(() => sendWaitingOne(tenantId, apart)), (await row(apart)).status], [0, null, "WAITING_PAYMENT"], "one workspace never sends in another's");
    await refused(inside(() => submissionDetail(live, asha.account, apart)), null, /belongs to somebody else/, "nor sees it");
    await sweepPortals();
    equal((await row(apart)).status, "SUBMITTED", "its own round does");
    assert.ok(needed.id);
    console.log(`portal-journey-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    const tenants = both.map((entry) => entry.tenantId);
    for (const { storageKey } of await q(`select "storageKey" from "FileObject" where "tenantId" = any($1::text[])`, [tenants])) await deletePrivateFile(storageKey).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((entry) => entry.table_name as string);
    for (const id of tenants) {
      for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [id]).catch(() => undefined);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]).catch(() => undefined);
    }
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
