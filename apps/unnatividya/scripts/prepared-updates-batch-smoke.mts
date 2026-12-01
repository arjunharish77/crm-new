import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { getPreparedUpdatesPreview, planPreparedUpdates, PREPARED_CHECKED_AT, PreparedUpdatesChangedError, stagePreparedUpdates } from "../src/lib/prepared-updates-batch";
import { categoryRowFor, feeForGroup, groupFromTimeZone, indianRow, SAARC_CATEGORY } from "../src/lib/fee-group";
import { loadPreparedCategoryFees } from "../src/lib/prepared-category-fees";
import { eligibilityRulesSchema } from "../src/lib/eligibility-rules";
import { revisionContentSchemas } from "../src/lib/catalog-revisions";

// Facts plan wave 1 (November 2026): every prepared fact matches the 30 November evidence, the
// SAARC fee group never takes the Indian row, and the batch loads the updates into each course's
// private draft (one-person CMS, facts plan Wave 2).
const root = join(import.meta.dirname, "..");
createRequire(import.meta.url)("dotenv").config({ path: join(root, ".env"), quiet: true });
const read = (path: string) => JSON.parse(readFileSync(join(root, path), "utf8"));
const evidence = read(`docs/FACTS_RECHECK_${PREPARED_CHECKED_AT}.json`);
const byId = new Map(evidence.programs.map((program: { courseId: string }) => [program.courseId, program]));
const fees = read("src/data/prepared-category-fees.json");
const corrections = read("src/data/prepared-fee-corrections.json");
const rules = read("src/data/prepared-eligibility-rules.json");
const texts = read("src/data/prepared-eligibility-drafts.json");
let checked = 0;

// 1. Prepared facts against the evidence.
assert.equal(evidence.programs.length, 30);
assert.equal(fees.length, 30);
for (const draft of fees) {
  const official = (byId.get(draft.courseId) as any).official;
  assert.equal(draft.expectedFee, official.feeInr, `${draft.courseId}: Indian fee`);
  assert.deepEqual(draft.categoryFees.rows.map((row: any) => [row.category, row.currency, row.total, row.perSemester, row.semesters]),
    official.rows.map((row: any) => [row.category, row.currency, row.total, row.perSemester, row.semesters]), `${draft.courseId}: fee table`);
  assert.ok(!draft.categoryFees.notes.some((note: string) => /nepal|bhutan|bangladesh|sri lanka/i.test(note)), `${draft.courseId}: no SAARC note (plan Q4)`);
  checked += draft.categoryFees.rows.length;
}
for (const correction of corrections) assert.equal(correction.fee, (byId.get(correction.courseId) as any).official.feeInr, `${correction.courseId}: correction`);
assert.equal(rules.length, 30);
assert.equal(texts.length, 30);
for (const rule of rules) assert.ok(eligibilityRulesSchema.safeParse(rule.rules).success, `${rule.courseId}: rule schema`);
assert.ok(texts.filter((text: any) => text.courseId.endsWith("-amity")).every((text: any) => text.foreignApplicantsOnly === true), "Amity states foreign-student rules only");

// 2. SAARC fee group (plan Q4).
assert.equal(groupFromTimeZone("Asia/Kathmandu"), "saarc");
assert.equal(groupFromTimeZone("Asia/Colombo"), "saarc");
assert.equal(groupFromTimeZone("Asia/Kolkata"), "indian");
assert.equal(groupFromTimeZone("Europe/London"), "nri");
const table = { checkedAt: "2026-11-30", sourceUrl: "https://example.invalid/fees", sourceLabel: "test", rows: [
  { category: SAARC_CATEGORY, currency: "INR" as const, total: 150000, perSemester: 37500, semesters: 4 },
  { category: "Indian applicants", currency: "INR" as const, total: 184000, perSemester: 46000, semesters: 4 },
  { category: "NRI applicants", currency: "USD" as const, total: 2772, perSemester: 693, semesters: 4 },
] };
assert.equal(indianRow(table)?.category, "Indian applicants", "the SAARC row is never the Indian row, even when listed first");
assert.equal(categoryRowFor(table, "saarc")?.total, 150000);
assert.equal(categoryRowFor(table, "nri")?.total, 2772, "NRI visitors never see the SAARC row");
assert.equal(categoryRowFor({ ...table, rows: table.rows.slice(1) }, "saarc")?.total, 2772, "without a SAARC row, they see the NRI fee as before");
assert.equal(feeForGroup({ fee: 184000, categoryFees: table }, "indian").kind, "listed");
const mbaDraft = fees.find((draft: any) => draft.courseId === "mba-muj");
const reloaded: any = loadPreparedCategoryFees({ fee_inr: 184000, data: { categoryFees: table } }, mbaDraft);
assert.ok(reloaded.data.categoryFees.rows.some((row: any) => row.category === SAARC_CATEGORY && row.total === 150000), "reloading the prepared table keeps the admin's SAARC row");
checked += 9;

// 3. Planning on a course still showing the old fee, with no table or rules (as BBA MUJ is live).
const plan = planPreparedUpdates("bba-muj", { slug: "online-bba-manipal-university-jaipur", name: "Online BBA", short_name: "BBA", university_id: "muj", level: "UG", program_type: "DEGREE",
  ugc_approved: true, stream: "Management", fee_inr: 139500, duration: "36 months", data: { eligibility: "10+2 or equivalent from a recognised board." } });
assert.deepEqual(plan.changes, ["Indian fee ₹1,39,500 → ₹1,44,000", "Fee table added", "Eligibility text, marked verified", "Eligibility checker rules"]);
assert.ok(revisionContentSchemas.course.safeParse(plan.content).success);
assert.equal((plan.content.data as any).dataQuality.eligibility, "verified");
const conflict = planPreparedUpdates("ba-smu", { ...plan.content, fee_inr: 75000, data: {} });
assert.ok(conflict.changes.includes("Eligibility text (sources still conflict: stays marked for review)") && conflict.held.some(note => note.startsWith("Eligibility:")), "a course with conflicting sources is not marked verified");
const amity = planPreparedUpdates("bba-amity", { ...plan.content, fee_inr: 199000, data: {} });
assert.ok(amity.held.some(note => note.startsWith("Fee table: The university's semester payments")), "Amity tables that don't add up wait for individual review");
checked += 6;

// 4. Staging on the local database, rolled back.
const url = process.env.UNNATIVIDYA_DATABASE_URL;
if (!url) throw new Error("UNNATIVIDYA_DATABASE_URL is required.");
if (!["localhost", "127.0.0.1", "::1"].includes(new URL(url).hostname)) throw new Error("This smoke check only uses the local website database.");
const pool = new Pool({ connectionString: url });
const db = await pool.connect();
try {
  await db.query("begin");
  const preview = await getPreparedUpdatesPreview(db, true);
  assert.equal(preview.length, 30);
  const ready = preview.filter(item => !item.reason).map(item => item.courseId);
  assert.ok(ready.length > 0, `Nothing to stage: ${JSON.stringify(preview.map(item => [item.courseId, item.reason]))}`);
  // A temporary administrator inside the rolled-back transaction (CI's database has none).
  const administrator = (await db.query<{ id: string }>("insert into cms_user(email,name,password_hash,role) values($1,'Prepared updates smoke','x','ADMIN') returning id", [`prepared-${Date.now()}@example.invalid`])).rows[0];
  const before = (await db.query("select id, fee_inr, data from course where id=any($1) order by id", [ready])).rows;
  const ids = await stagePreparedUpdates(db, administrator.id, ready);
  assert.equal(ids.length, ready.length);
  const after = (await db.query("select id, fee_inr, data from course where id=any($1) order by id", [ready])).rows;
  assert.deepEqual(after, before, "Staging must not change public course records");
  const drafts = (await db.query<{ entity_id: string; reason: string; proposed_content: Record<string, any> }>("select entity_id, reason, proposed_content from catalog_working_draft where entity_type='course' and entity_id=any($1)", [ids])).rows;
  assert.equal(drafts.length, ready.length, "one draft per course");
  assert.ok(drafts.every(row => row.reason.includes(`Checked against the official university sources on ${PREPARED_CHECKED_AT}:`)));
  assert.ok(drafts.every(row => revisionContentSchemas.course.safeParse(row.proposed_content).success), "every draft is publishable");
  assert.equal(drafts.find(row => row.entity_id === "mba-muj")?.proposed_content.fee_inr ?? 184000, 184000);
  // The drafts now hold the updates: nothing is left to load, and a repeat is refused.
  const left = (await getPreparedUpdatesPreview(db)).filter(item => !item.reason);
  assert.deepEqual(left.map(item => [item.courseId, item.changes]), [], "nothing left to load");
  await assert.rejects(stagePreparedUpdates(db, administrator.id, ready), PreparedUpdatesChangedError, "A repeated load must be refused");
  await db.query("rollback");
  console.log(`PASS ${checked} checks on prepared facts and SAARC fees; ${ready.length} local course drafts loaded privately and rolled back`);
} catch (error) { await db.query("rollback").catch(() => {}); throw error; }
finally { db.release(); await pool.end(); }
