/**
 * Local-only real-database check that every commission entry is paid once, in one payout, and that the sums are right
 * (audit of January 2027, INT-01 to INT-06):
 *   - cycles begin and end at midnight of the workspace's own clock, in India and west of Greenwich, and follow each
 *     other without a gap; two presses at once make one; the next one waits until the newest has ended;
 *   - an entry that comes after an approval goes to the next payout; computing twice, or two cycles at once, holds no
 *     entry twice; a payout below the smallest amount moves on, one on hold or disputed stays as it is;
 *   - nothing is approved before its cycle has ended, by hand or by itself, or when its entries don't add up;
 *   - five adjustments at once are all in the total; ten times 0.10 is 1.00;
 *   - two presses make one invoice and use one number; a try that fails uses none; an invoice whose PDF couldn't be kept
 *     gets it at the next download; cancel and reissue is done whole or not at all.
 * Run it on a DISPOSABLE cluster, once as is and once with ENFORCE_TENANT_RLS=true and a restricted
 * TENANT_DATABASE_URL (scripts/db-setup-tenant-role-local.js). Temporary workspaces, removed afterwards.
 * Run: npx tsx scripts/payouts-paid-once-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { writeCommissionLedgerEntry } from "../src/lib/server/commission";
import { cancelAndReissuePartnerInvoice, generatePartnerInvoiceForPayout, getPartnerInvoiceDownloadByToken, getPartnerInvoicePdfSignedUrl, mintPartnerInvoiceDownloadToken } from "../src/lib/server/partner-invoices";
import { createPayoutDispute } from "../src/lib/server/payout-disputes";
import {
  approvePayout, computePayoutsForCycle, createPayoutAdjustment, generateNextPayoutCycle, generatePayoutStatementCsv, getPayoutBreakdownForPartner,
  holdPayout, releasePayoutHold, upsertPartnerPayoutSettingsForTenant,
} from "../src/lib/server/payouts";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const DAY = 86_400_000;

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) {
    assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
    // On GitHub Actions the default port is CI's own throwaway database (the "Database smoke tests" step).
    if (process.env.GITHUB_ACTIONS !== "true") assert.notEqual(new URL(url).port || "5432", "5432", "A disposable cluster on its own port is required");
  }
  const { Pool } = require("pg");
  const owner = new Pool({ connectionString: d.directDatabaseUrl(), max: 2 });
  const q = async (sql: string, args: unknown[] = []) => (await owner.query(sql, args)).rows as any[];
  const files = mkdtempSync(path.join(tmpdir(), "payouts-paid-once-"));
  process.env.FILE_STORAGE_ROOT = files;
  process.env.FILE_DOWNLOAD_SIGNING_SECRET ||= randomUUID();
  let checks = 0;
  const failed: string[] = [];
  // Every part runs, so that one run says everything that is wrong.
  const part = async (name: string, run: () => Promise<void>) => { try { await run(); } catch (error) { failed.push(`${name}: ${(error as Error).message.split("\n")[0]}`); } };
  const equal = (actual: unknown, expected: unknown, label: string) => { try { assert.deepEqual(actual, expected); checks++; } catch { failed.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`); } };
  const refused = async (work: Promise<unknown>, reason: RegExp, label: string) => {
    const said = await work.then(() => "nothing was refused", (error: any) => `${error?.code ?? ""} ${error?.message}`);
    equal(reason.test(said) || said, true, label);
  };
  const tenants: string[] = [];

  const workspace = async (timezone: string, settings: Record<string, unknown> = {}) => {
    const tenantId = randomUUID();
    tenants.push(tenantId);
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Payouts paid once smoke', now())`, [tenantId]);
    await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), tenantId, { generalSettings: { timezone } }]);
    const person = async (name: string, permissions: Record<string, unknown>) => {
      const [id, roleId] = [randomUUID(), randomUUID()];
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `${name} ${id.slice(0, 4)}`, permissions]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, $4, 'x', $5, 'ACTIVE', now())`, [id, tenantId, `paid.${id.slice(0, 8)}@smoke.invalid`, name, roleId]);
      return id;
    };
    const admin = (await getCurrentUserById(await person("Admin", { modules: { admin: "full" }, recordAccess: "ALL", isTenantAdmin: true }))) as any;
    const as = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: admin.id, roleId: admin.roleId ?? null }, run);
    const partner = async (organizationId: string | null = null, role = "PRIMARY") => {
      const id = await person("Partner", { isPartnerRole: true, recordAccess: "OWN" });
      await q(`insert into "PartnerProfile" (id, "tenantId", "userId", "legalBusinessName", "registeredState", "partnerOrganizationId", "partnerLoginRole", "updatedAt") values ($1, $2, $3, 'Smoke Partners', 'Karnataka', $4, $5, now())`, [randomUUID(), tenantId, id, organizationId, role]);
      return id;
    };
    const set = (more: Record<string, unknown> = {}) => as(() => upsertPartnerPayoutSettingsForTenant(admin, { cycleFrequency: "MONTHLY", cycleAnchorDay: 1, companyLegalName: "Smoke Company", companyState: "Karnataka", ...settings, ...more } as any));
    await set();
    const earn = (partnerId: string, amount: number, at: Date, entryType = "EARNED") => as(() => writeCommissionLedgerEntry(admin, { partnerId, entryType: entryType as any, baseAmount: null, commissionAmount: amount, triggerEvent: "SMOKE", createdAt: at.toISOString() }));
    const cycles = () => q(`select id, "cycleLabel", "startDate", "endDate", to_char("startDate" at time zone $2, 'YYYY-MM-DD HH24:MI') as "from", to_char("endDate" at time zone $2, 'YYYY-MM-DD HH24:MI') as "to" from "PayoutCycle" where "tenantId" = $1 order by "startDate"`, [tenantId, timezone]);
    const cycle = async (from: string, to: string) => { const id = randomUUID(); await q(`insert into "PayoutCycle" (id, "tenantId", "cycleLabel", "startDate", "endDate", status) values ($1, $2, 'Before', $3, $4, 'OPEN')`, [id, tenantId, from, to]); return id; };
    const next = () => as(() => generateNextPayoutCycle(admin));
    const compute = (cycleId: string) => as(() => computePayoutsForCycle(admin, cycleId));
    /** The payouts of a partner, oldest cycle first: cycle, status, total, what their entries add up to, how many. */
    const payouts = (partnerId: string) => q(
      `select p.id, p."payoutCycleId" as cycle, p.status, p."totalCommissionAmount"::text as total, p."invoiceId", p."isHeld",
              coalesce(sum(case when l."entryType" = 'CORRECTION_DEBIT' then -l."commissionAmount" else l."commissionAmount" end), 0)::numeric(16,2)::text as entries, count(l.id)::int as n
         from "Payout" p join "PayoutCycle" c on c.id = p."payoutCycleId" left join "PayoutEntry" e on e."payoutId" = p.id left join "CommissionLedger" l on l.id = e."ledgerEntryId"
        where p."tenantId" = $1 and p."partnerId" = $2 group by p.id, c."startDate" order by c."startDate"`, [tenantId, partnerId]);
    const shown = async (partnerId: string) => (await payouts(partnerId)).map((row) => [row.cycle, row.status, row.total, row.entries]);
    const approve = (payoutId: string) => as(() => approvePayout(admin, payoutId));
    return { tenantId, admin, as, partner, set, earn, cycles, cycle, next, compute, payouts, shown, approve };
  };

  try {
    // ---- The days of a cycle ----
    for (const zone of ["Asia/Kolkata", "America/New_York"]) {
      await part(`cycles in ${zone}`, async () => {
        const w = await workspace(zone);
        // An old cycle that began and ended at an odd time of the day.
        await w.cycle(new Date(Date.now() - 130 * DAY - 7_654_321).toISOString(), new Date(Date.now() - 100 * DAY - 7_654_321).toISOString());
        let made = 0;
        for (; made < 8; made++) if (!(await w.next().catch(() => null))) break;
        const all = await w.cycles(), today = (await q(`select to_char(now() at time zone $1, 'YYYY-MM-DD') as day`, [zone]))[0].day;
        equal(made === all.length - 1 && made >= 3 && made <= 5, true, `${zone}: as many cycles as months until today, then no more (${made})`);
        equal(all.slice(1).map((row) => row.to.slice(8)), all.slice(1).map(() => "01 00:00"), `${zone}: every cycle ends at midnight of the first of a month`);
        equal(all.slice(1).every((row, index) => +row.startDate === +all[index].endDate), true, `${zone}: each begins where the last one ended`);
        equal(all.at(-1).from.slice(0, 7), today.slice(0, 7), `${zone}: the newest holds today`);
        const last = all.at(-1), dmy = (day: string) => day.slice(0, 10).split("-").reverse().join("/"), lastDay = new Date(Date.parse(`${last.to.slice(0, 10)}T00:00:00Z`) - DAY).toISOString();
        equal(last.cycleLabel, `${dmy(last.from)} to ${dmy(lastDay)}`, `${zone}: the name says the first and the last day`);
        await refused(w.next(), new RegExp(`PAYOUT_CYCLE_RUNNING .*${dmy(last.to)}`), `${zone}: the next one waits, and the sentence says until when`);
      });
    }

    const w = await workspace("Asia/Kolkata");
    await part("two presses at once", async () => {
      const pressed = await Promise.allSettled([w.next(), w.next(), w.next()]);
      equal([pressed.filter((one) => one.status === "fulfilled").length, (await w.cycles()).length], [1, 1], "three presses at once make one cycle");
      equal(pressed.filter((one) => one.status === "rejected").every((one: any) => /^(PAYOUT_CYCLE_RUNNING)$/.test(one.reason.code)), true, "the others are told why");
    });
    await part("an overlapping cycle", async () => {
      const [running] = await w.cycles();
      await refused(w.cycle(new Date(+running.startDate + DAY).toISOString(), new Date(+running.endDate + DAY).toISOString()), /23P01/, "the database takes no cycle over the days of another");
    });
    const [running] = await w.cycles();
    // Two whole months before it, and the entries in them.
    const before = (days: number) => new Date(+running.startDate - days * DAY);
    const ended = await w.cycle(before(30).toISOString(), running.startDate.toISOString());
    const older = await w.cycle(before(60).toISOString(), before(30).toISOString());
    const R = running.id, E = ended, O = older, soon = new Date(Math.min(Date.now(), +running.endDate - 1000));

    // ---- Which entries a payout holds (INT-01, INT-02) ----
    const late = await w.partner();
    await part("a late entry", async () => {
      await w.earn(late, 1000, before(10));
      await w.compute(E);
      equal(await w.shown(late), [[E, "DRAFT", "1000.00", "1000.00"]], "the payout holds its entry");
      await w.approve((await w.payouts(late))[0].id);
      await w.earn(late, 500, before(9));
      await Promise.all([w.compute(E), w.compute(E)]);
      equal(await w.shown(late), [[E, "APPROVED", "1000.00", "1000.00"]], "an approved payout stays as it was");
      await w.compute(R);
      equal(await w.shown(late), [[E, "APPROVED", "1000.00", "1000.00"], [R, "DRAFT", "500.00", "500.00"]], "what came later is in the next payout, however old it is");
      const [first, second] = await w.payouts(late);
      for (const [payout, total, entries] of [[first, 1000, 1], [second, 500, 1]] as const) {
        const shown: any = await w.as(() => getPayoutBreakdownForPartner(w.admin, payout.id));
        equal([shown.ledgerEntries.length, shown.ledgerEntries.reduce((sum: number, one: any) => sum + Number(one.commissionAmount), 0)], [entries, total], "the lines add up to the total");
      }
      equal((await w.as(() => generatePayoutStatementCsv(w.admin, first.id)))!.split("\n").slice(6).map((line) => line.split(",").at(-1)), ["1000.00"], "the statement lists the same lines");
    });

    await part("computing at the same moment", async () => {
      const partner = await w.partner();
      for (const days of [45, 20, 10]) await w.earn(partner, 200, before(days));
      await w.earn(partner, 200, soon);
      const runs = await Promise.allSettled([w.compute(O), w.compute(E), w.compute(R), w.compute(E), w.compute(O), w.compute(R)]);
      equal(runs.filter((one) => one.status === "rejected").map((one: any) => one.reason.message), [], "six at once don't get in each other's way");
      const rows = await w.payouts(partner);
      equal([rows.reduce((sum, row) => sum + Number(row.total), 0), rows.every((row) => row.total === row.entries)], [800, true], "every entry is counted once");
      // The older ones computed again take back what belongs to their days.
      for (const id of [R, E, O]) await w.compute(id);
      equal(await w.shown(partner), [[O, "DRAFT", "200.00", "200.00"], [E, "DRAFT", "400.00", "400.00"], [R, "DRAFT", "200.00", "200.00"]], "a cycle computed after a later one still gets its own entries");
    });

    await part("an organisation", async () => {
      const organization = randomUUID();
      await q(`insert into "PartnerOrganization" (id, "tenantId", name, "updatedAt") values ($1, $2, 'Smoke organisation', now())`, [organization, w.tenantId]);
      const first = await w.partner(organization), second = await w.partner(organization, "FINANCE");
      await w.earn(first, 100.1, before(5)); await w.earn(second, 200.2, before(5));
      await w.compute(E);
      equal([await w.shown(first), await w.shown(second)], [[[E, "DRAFT", "300.30", "300.30"]], []], "the members of an organisation are paid together");
    });

    // ---- A payout below the smallest amount (INT-02) ----
    await part("a small draft", async () => {
      await w.set({ minimumPayoutAmount: 100 });
      const [small, held, disputed, taken] = [await w.partner(), await w.partner(), await w.partner(), await w.partner()];
      for (const one of [small, held, disputed]) await w.earn(one, 40, before(10));
      await w.earn(taken, 300, before(10));
      await w.compute(E);
      const id = async (partnerId: string) => (await w.payouts(partnerId))[0].id as string;
      await refused(w.approve(await id(small)), /PAYOUT_BELOW_MINIMUM/, "it can't be approved");
      const [heldId, disputedId] = [await id(held), await id(disputed)];
      await w.as(() => holdPayout(w.admin, heldId, "Papers missing"));
      await w.as(() => createPayoutDispute(w.admin, disputedId, "Too little"));
      await w.earn(taken, 300, before(9), "CORRECTION_DEBIT");
      for (const one of [small, held, disputed]) await w.earn(one, 80, soon);
      await w.compute(R);
      equal(await w.shown(small), [[R, "DRAFT", "120.00", "120.00"]], "it moves on to the next payout, and the empty one goes");
      equal(await w.shown(held), [[E, "DRAFT", "40.00", "40.00"], [R, "DRAFT", "80.00", "80.00"]], "one on hold stays as it is");
      equal(await w.shown(disputed), [[E, "DRAFT", "40.00", "40.00"], [R, "DRAFT", "80.00", "80.00"]], "a disputed one stays as it is");
      await w.compute(E);
      equal(await w.shown(taken), [], "one that became zero is removed");
      await w.set({ minimumPayoutAmount: 0 });
      await w.as(() => releasePayoutHold(w.admin, heldId));
      await w.compute(E);
      await w.approve(heldId);
      equal(await w.shown(held), [[E, "APPROVED", "40.00", "40.00"], [R, "DRAFT", "80.00", "80.00"]], "released, it can be approved");
    });

    // ---- Approval only after the end (INT-01) ----
    await part("approval", async () => {
      const [early, oldDraft] = [await w.partner(), await w.partner()];
      await w.earn(early, 250, soon);
      await w.compute(R);
      const to = (await w.cycles()).at(-1).to.slice(0, 10).split("-").reverse().join("/");
      await refused(w.approve((await w.payouts(early))[0].id), new RegExp(`PAYOUT_CYCLE_RUNNING .*${to}`), "before the end it is refused, with the day from which it can be approved");
      const wrong = randomUUID();
      await q(`insert into "Payout" (id, "tenantId", "payoutCycleId", "partnerId", "totalCommissionAmount", status, "updatedAt") values ($1, $2, $3, $4, 70, 'DRAFT', now())`, [wrong, w.tenantId, E, oldDraft]);
      await w.earn(oldDraft, 90, before(3));
      await refused(w.approve(wrong), /PAYOUT_NOT_ADDING_UP .*[Cc]ompute/, "a total that isn't the sum of its entries is refused");
      await w.compute(E);
      await w.approve(wrong);
      equal(await w.shown(oldDraft), [[E, "APPROVED", "90.00", "90.00"]], "computed again, it can be approved");
      // The small ones that approve themselves wait for the end too.
      await w.set({ approvalMode: "AUTO_BELOW_THRESHOLD", autoApproveBelowAmount: 500, minimumPayoutAmount: 50 });
      const [auto, big, tiny] = [await w.partner(), await w.partner(), await w.partner()];
      await w.earn(auto, 300, before(3)); await w.earn(auto, 300, soon); await w.earn(big, 500.01, before(3)); await w.earn(tiny, 49.99, before(3));
      await w.compute(R); await w.compute(E);
      equal([await w.shown(auto), await w.shown(big), await w.shown(tiny)], [[[E, "APPROVED", "300.00", "300.00"], [R, "DRAFT", "300.00", "300.00"]], [[E, "DRAFT", "500.01", "500.01"]], [[E, "DRAFT", "49.99", "49.99"]]], "a small payout approves itself after the end, not before");
      await w.set();
    });

    // ---- Adjustments and sums (INT-03, INT-04) ----
    await part("adjustments", async () => {
      const partner = await w.partner();
      await w.earn(partner, 100, before(4));
      await w.compute(E);
      const { id } = (await w.payouts(partner))[0];
      const adjust = (amount: number, direction = "CREDIT") => w.as(() => createPayoutAdjustment(w.admin, id, { direction: direction as any, amount, reason: "Bonus" }));
      const five = await Promise.allSettled([...Array.from({ length: 5 }, () => adjust(10)), w.compute(E), w.compute(E)]);
      equal(five.filter((one) => one.status === "rejected").length, 0, "five at once, while it is computed, all go through");
      equal((await w.payouts(partner)).map((row) => [row.total, row.entries, row.n]), [["150.00", "150.00", 6]], "all five are in the total, each with its entry");
      await refused(adjust(10.005), /INVALID_ADJUSTMENT_AMOUNT|two decimals/, "an amount with three decimals is refused");
      equal((await w.payouts(partner))[0].n, 6, "and writes nothing");
      await w.approve(id);
      await adjust(0.1, "DEBIT");
      equal((await w.payouts(partner)).map((row) => [row.status, row.total, row.entries]), [["APPROVED", "149.90", "149.90"]], "an approved payout still adds up after an adjustment");
    });
    await part("sums of 0.10", async () => {
      const partner = await w.partner();
      for (let i = 0; i < 10; i++) await w.earn(partner, 0.1, before(4));
      const payouts: any = await w.compute(E), mine = payouts.find((row: any) => row.partnerId === partner);
      equal(mine.totalCommissionAmount, "1.00", "ten times 0.10 is 1.00");
      await w.approve(mine.id);
      const invoice: any = await w.as(() => generatePartnerInvoiceForPayout(w.admin, mine.id));
      equal([invoice.taxableValue, invoice.lineItems.length, invoice.lineItems.reduce((sum: number, line: any) => sum + Math.round(line.amount * 100), 0)], ["1.00", 10, 100], "and so says the invoice");
    });

    // ---- Invoices (INT-06) ----
    const approved = async (amount = 1000) => {
      const partner = await w.partner();
      await w.earn(partner, amount, before(4));
      const rows: any = await w.compute(E), payout = rows.find((row: any) => row.partnerId === partner);
      await w.approve(payout.id);
      const counter = async () => (await q(`select "invoiceNumberCounter" as n from "PartnerProfile" where "userId" = $1`, [partner]))[0].n as number;
      const invoices = () => q(`select id, "invoiceNumber" as number, status, "pdfStoragePath" as path, "supersedesInvoiceId" as instead from "PartnerInvoice" where "payoutId" = $1 order by "createdAt", "invoiceNumber"`, [payout.id]);
      const make = () => w.as(() => generatePartnerInvoiceForPayout(w.admin, payout.id)) as Promise<any>;
      const reissue = (invoiceId: string) => w.as(() => cancelAndReissuePartnerInvoice(w.admin, invoiceId, "Wrong tax number")) as Promise<any>;
      const now = async () => (await w.payouts(partner))[0];
      // A number that is already on another invoice of the partner: the next try fails at the very end.
      const takeNumber = async (number: string) => { await q(`insert into "PartnerInvoice" (id, "tenantId", "partnerId", "payoutId", "invoiceNumber", "invoiceDate", "supplierSnapshot", "recipientSnapshot", "lineItems", "taxableValue", "totalAmount", "isGstInvoice", status) values ($1, $2, $3, $4, $5, now(), '{}', '{}', '[]', 0, 0, false, 'CANCELLED')`, [randomUUID(), w.tenantId, partner, payout.id, number]); };
      return { partner, payout, counter, invoices, make, reissue, now, takeNumber };
    };
    await part("two invoices at once", async () => {
      const one = await approved();
      const pressed = await Promise.allSettled([one.make(), one.make(), one.make()]);
      equal([pressed.filter((x) => x.status === "fulfilled").length, (await one.invoices()).length, await one.counter()], [1, 1, 1], "three presses make one invoice and use one number");
      const [invoice] = await one.invoices(), payout = await one.now();
      equal([payout.status, payout.invoiceId], ["INVOICED", invoice.id], "the payout points at it");
    });
    await part("a try that fails", async () => {
      const one = await approved();
      await one.takeNumber("INV-1");
      await one.make().then(() => failed.push("a used number was taken again"), () => undefined);
      equal([await one.counter(), (await one.now()).status, (await one.invoices()).filter((row) => row.status === "ISSUED").length], [0, "APPROVED", 0], "it uses no number and leaves the payout as it was");
    });
    await part("a PDF that can't be kept", async () => {
      const [one, two] = [await approved(), await approved()];
      const broken = path.join(files, "not-a-folder");
      writeFileSync(broken, "");
      process.env.FILE_STORAGE_ROOT = broken;
      const made = [await one.make().catch(() => null), await two.make().catch(() => null)];
      process.env.FILE_STORAGE_ROOT = files;
      equal([made.every(Boolean), (await one.now()).status, (await one.invoices()).map((row) => [row.status, row.path])], [true, "INVOICED", [["ISSUED", null]]], "the invoice is made all the same");
      const file: any = await w.as(() => getPartnerInvoicePdfSignedUrl(w.admin, made[0].id));
      equal(file?.file?.subarray(0, 4).toString(), "%PDF", "the next download draws it");
      equal(!!(await one.invoices())[0].path, true, "and keeps it");
      const { token } = await w.as(() => mintPartnerInvoiceDownloadToken(w.admin, made[1].id));
      const linked = await getPartnerInvoiceDownloadByToken(made[1].id, token);
      equal(linked.file.subarray(0, 4).toString(), "%PDF", "so does a download by link, without signing in");
    });
    await part("cancel and reissue", async () => {
      const one = await approved();
      const first = await one.make();
      const pressed = await Promise.allSettled([one.reissue(first.id), one.reissue(first.id)]);
      const rows = await one.invoices(), payout = await one.now();
      equal(pressed.filter((x) => x.status === "fulfilled").length, 1, "two presses reissue once");
      equal(rows.map((row) => [row.number, row.status, row.instead]), [["INV-1", "CANCELLED", null], ["INV-2", "ISSUED", first.id]], "the old one is cancelled, the new one has the next number");
      equal([payout.status, payout.invoiceId, await one.counter()], ["INVOICED", rows[1].id, 2], "the payout points at the new one");
      await one.takeNumber("INV-3");
      await one.reissue(rows[1].id).then(() => failed.push("a used number was taken again"), () => undefined);
      equal([(await one.invoices()).find((row) => row.id === rows[1].id).status, (await one.now()).invoiceId, await one.counter()], ["ISSUED", rows[1].id, 2], "one that fails leaves the invoice as it was");
      equal((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityType" = 'PARTNER_INVOICE' and "entityId" = $2 and action = 'UPDATE'`, [w.tenantId, rows[1].id]))[0].n, 0, "and says nothing of a cancellation in the audit log");
    });

    // ---- The nightly look ----
    await part("the nightly look", async () => {
      const { payoutsNotAddingUp } = await import("../src/lib/server/housekeeping");
      const mine = async () => (await payoutsNotAddingUp()).find((row: any) => row.tenantId === w.tenantId)?.payouts ?? 0;
      equal(await mine(), 0, "every payout past draft adds up");
      await q(`update "Payout" set "totalCommissionAmount" = "totalCommissionAmount" + 1 where id = (select id from "Payout" where "tenantId" = $1 and status = 'APPROVED' limit 1)`, [w.tenantId]);
      equal(await mine(), 1, "one that doesn't is found");
    });
  } finally {
    rmSync(files, { recursive: true, force: true });
    // The commission ledger is append-only (a trigger refuses a delete): removed with triggers off, then everything else.
    const client = await owner.connect();
    try {
      await client.query("begin");
      await client.query("set local session_replication_role = replica");
      await client.query(`delete from "PayoutEntry" where "tenantId" = any($1::text[])`, [tenants]);
      await client.query(`update "Payout" set "invoiceId" = null where "tenantId" = any($1::text[])`, [tenants]);
      await client.query(`delete from "CommissionLedger" where "tenantId" = any($1::text[])`, [tenants]);
      await client.query("commit");
    } finally { client.release(); }
    const tables = (await q(`select table_name as name from information_schema.columns c join information_schema.tables t using (table_schema, table_name) where table_schema = 'public' and column_name = 'tenantId' and t.table_type = 'BASE TABLE'`)).map((row) => row.name as string);
    let gone = false;
    for (let pass = 0; pass < 6 && !gone; pass++) {
      for (const table of tables) await q(`delete from "${table}" where "tenantId"::text = any($1::text[])`, [tenants]).catch(() => undefined);
      gone = await q(`delete from "Tenant" where id = any($1::text[])`, [tenants]).then(() => true, () => false);
    }
    if (!gone) console.warn("cleanup: the temporary workspaces were not fully removed");
    await owner.end();
  }
  if (failed.length) { for (const line of failed) console.error(`- ${line}`); throw new Error(`${failed.length} of ${failed.length + checks} checks failed`); }
  console.log(`Payouts paid once smoke passed (${checks} checks, ${process.env.ENFORCE_TENANT_RLS === "true" ? "restricted role" : "owner pool"}).`);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
