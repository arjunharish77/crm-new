import assert from "node:assert/strict";
import { join } from "node:path";
import { createRequire } from "node:module";
import { Pool } from "pg";
import { mergeDraft, saveCatalogDraft, discardCatalogDraft, publishCatalogRecord, unpublishCatalogRecord, restoreCatalogVersion, catalogDraft, liveRecord, CmsError } from "../src/lib/cms-catalog";
import { blockHash, compareBlockWithPage, factChecks, factStatus, markVerified, stampVerified, RECHECK_DAYS } from "../src/lib/cms-facts";
import { planBulk, runBulk } from "../src/lib/cms-bulk";
import { applySheetRow, courseCsvRow, parseCsv, readSheet, toCsv, CsvError } from "../src/lib/facts-csv";
import { exportFactsCsv, importFactsCsv, planFactsImport } from "../src/lib/facts-csv-server";
import { amountOnPage, isOfficialSourceUrl, readableText } from "../src/lib/source-fetch";
import { revisionContent } from "../src/lib/catalog-revisions";
import { publishDraft, saveDraft, discardDraft, openDraft } from "../src/lib/article-revisions";
import { todayInIndia } from "../src/lib/source-checks";
import { loadPreviewSnapshot } from "../src/lib/catalog-preview";

// One-person CMS (facts plan Wave 2): drafts, merge, publish, verify, bulk and the fees sheet.
// Pure checks first, then the database flow inside one transaction that is always rolled back.
const root = join(import.meta.dirname, "..");
createRequire(import.meta.url)("dotenv").config({ path: join(root, ".env"), quiet: true });
let checks = 0;
const ok = (value: unknown, message: string) => { assert.ok(value, message); checks++; };
const eq = (actual: unknown, expected: unknown, message: string) => { assert.deepEqual(actual, expected, message); checks++; };

// 1. Three-way merge.
{
  const base = { name: "A", short_name: "A", slug: "a", data: { x: 1, y: 1, z: 1 } };
  const live = { ...base, name: "A live", data: { x: 1, y: 2, z: 1 } };
  const draft = { ...base, short_name: "A draft", data: { x: 9, y: 1, z: 1 } };
  const merged = mergeDraft("university", base, draft, live);
  eq(merged.conflicts, [], "no conflicts when different fields change");
  eq([merged.content.name, merged.content.short_name, (merged.content.data as any).x, (merged.content.data as any).y], ["A live", "A draft", 9, 2], "merge keeps both sides");
  const clash = mergeDraft("university", base, { ...base, data: { x: 5, y: 1, z: 1 } }, { ...base, data: { x: 6, y: 1, z: 1 } });
  eq(clash.conflicts, ["data.x"], "same field changed both ways is a conflict");
  const removed = mergeDraft("university", base, { ...base, data: { x: 1, y: 1 } }, live);
  ok(!("z" in (removed.content.data as object)), "a field removed in the draft stays removed");
}

// 2. Fact blocks: verification stamps don't change the hash; the value does.
{
  const content = { fee_inr: 144000, data: { categoryFees: { checkedAt: "2026-11-30", sourceUrl: "https://www.onlinemanipal.com/x", sourceLabel: "x", rows: [{ category: "Indian applicants", currency: "INR", total: 144000, perSemester: 24000, semesters: 6 }] }, eligibility: "10+2 with 50%" } };
  const stamped = stampVerified(content, "fees", "https://www.onlinemanipal.com/x", "2026-12-01");
  eq(blockHash(stamped, "fees"), blockHash(content, "fees"), "stamping fees keeps the fees hash");
  eq((stamped.data as any).feeReview, { status: "verified", checkedAt: "2026-12-01", sourceUrl: "https://www.onlinemanipal.com/x" }, "stamp writes the review");
  ok(blockHash({ ...content, fee_inr: 150000 }, "fees") !== blockHash(content, "fees"), "a fee change changes the hash");
  const verifiedAt = new Date(Date.now() - 5 * 86400000).toISOString();
  const row = { entity_type: "course", entity_id: "x", block: "fees", verified_hash: blockHash(content, "fees"), verified_at: verifiedAt, verified_by: null, verified_source_url: null, source_checked_at: null, source_result: null, source_url: null, source_findings: {} } as any;
  eq(factStatus(content, "fees", row).state, "verified", "recent verification is Verified");
  eq(factStatus({ ...content, fee_inr: 150000 }, "fees", row).state, "needs-check", "changed value Needs check");
  eq(factStatus(content, "fees", { ...row, verified_at: new Date(Date.now() - (RECHECK_DAYS + 1) * 86400000).toISOString() }).state, "needs-check", `over ${RECHECK_DAYS} days Needs check`);
  eq(factStatus(content, "fees", { ...row, source_result: "DIFFERENT", source_checked_at: new Date().toISOString() }).state, "changed-at-source", "a later difference is Changed at source");
  eq(factStatus(content, "fees", row, new Date().toISOString()).state, "changed-at-source", "a later weekly change is Changed at source");
  eq(factStatus(content, "fees", null).state, "needs-check", "never verified Needs check");

  const page = { url: "https://www.onlinemanipal.com/x", html: "<p>Total ₹1,44,000</p><script>{\"fee\":\"24,000\"}</script>", text: readableText("<p>Total ₹1,44,000</p>") };
  ok(amountOnPage(page, 144000) && amountOnPage(page, 24000) && !amountOnPage(page, 14400), "amounts are matched whole, in Indian grouping");
  eq(compareBlockWithPage(content, "fees", page).result, "MATCH", "all amounts found is a match");
  eq(compareBlockWithPage({ ...content, fee_inr: 139500 }, "fees", page).result, "DIFFERENT", "a missing amount is a difference");
  eq(compareBlockWithPage(content, "eligibility", { ...page, text: "Eligibility: 10+2 with 45% marks" }).result, "DIFFERENT", "different minimum marks");
  ok(isOfficialSourceUrl("https://www.onlinemanipal.com/a") && !isOfficialSourceUrl("http://www.onlinemanipal.com/a") && !isOfficialSourceUrl("https://evil.example/a") && !isOfficialSourceUrl("https://www.onlinemanipal.com:8443/a"), "only official https hosts");
}

// 3. The fees sheet.
{
  eq(parseCsv("a,b\r\n\"x, \"\"y\"\"\",2\n"), [["a", "b"], ["x, \"y\"", "2"]], "CSV quotes and commas");
  const content = { name: "MBA", fee_inr: 184000, data: { eligibility: "Graduate with 50%", feeReview: { checkedAt: "2026-11-30", sourceUrl: "https://www.onlinemanipal.com/mba" }, categoryFees: { checkedAt: "2026-11-30", sourceUrl: "https://www.onlinemanipal.com/mba", sourceLabel: "x", rows: [
    { category: "Indian applicants", currency: "INR", total: 184000, perSemester: 46000, semesters: 4 },
    { category: "NRI applicants", currency: "USD", total: 3700, perSemester: 925, semesters: 4 }] } } };
  const row = courseCsvRow("mba-muj", "MUJ", content);
  eq([row.indian_fee_inr, row.nri_currency, row.nri_total, row.semesters, row.saarc_total_inr], ["184000", "USD", "3700", "4", ""], "export row");
  const csv = toCsv([row, { ...row, course_id: "=cmd()" }]);
  ok(csv.includes("'=cmd()"), "formula-like cells are neutralised");
  const sheet = readSheet(csv);
  eq(sheet[1].value.course_id, "=cmd()", "the prefix is removed again on import");
  const unchanged = applySheetRow(content, row, row, "2026-12-01");
  eq(unchanged.changed, [], "an unchanged row changes nothing");
  const withSaarc = applySheetRow(content, row, { ...row, saarc_total_inr: "1,84,000", saarc_per_semester_inr: "46000" }, "2026-12-01");
  eq(withSaarc.errors, [], "SAARC fee accepted");
  eq(((withSaarc.content.data as any).categoryFees.rows as any[]).find(r => /nepal/i.test(r.category)), { category: "Nepal, Bhutan, Bangladesh and Sri Lanka applicants", currency: "INR", total: 184000, perSemester: 46000, semesters: 4 }, "SAARC row in INR");
  const bad = applySheetRow(content, row, { ...row, nri_currency: "EUR", indian_fee_inr: "abc" }, "2026-12-01");
  ok(bad.errors.length >= 2 && bad.content === content, "bad values are refused and change nothing");
  const fee = applySheetRow(content, row, { ...row, indian_fee_inr: "190000", indian_per_semester_inr: "47500" }, "2026-12-01");
  eq([fee.content.fee_inr, (fee.content.data as any).categoryFees.rows[0].total], [190000, 190000], "the Indian fee and its table row move together");
  const elig = applySheetRow({ ...content, data: { ...content.data, eligibilityRules: {} } }, row, { ...row, eligibility: "Any bachelor's degree" }, "2026-12-01");
  ok(!("eligibilityRules" in (elig.content.data as object)) && (elig.content.data as any).dataQuality.eligibility === "generic", "new eligibility text drops the old checker rules");
  assert.throws(() => readSheet("course_id,fee\nx,1"), CsvError); checks++;
}

// 4. Database flow, rolled back.
const pool = new Pool({ connectionString: process.env.UNNATIVIDYA_DATABASE_URL });
const db = await pool.connect();
try {
  await db.query("begin");
  // A temporary administrator inside the rolled-back transaction (CI's database has none).
  const admin = (await db.query<{ id: string }>("insert into cms_user(email,name,password_hash,role) values($1,'CMS core smoke','x','ADMIN') returning id", [`cms-core-${Date.now()}@example.invalid`])).rows[0];
  ok(admin, "temporary admin created");
  const id = "bba-muj";
  await db.query("delete from catalog_working_draft where entity_type='course' and entity_id=$1", [id]);
  const live = (await liveRecord(db, "course", id))!;
  const content = revisionContent("course", live) as any;

  // Save, save again with a stale version, publish.
  const saved = await saveCatalogDraft(db, admin.id, "course", id, { content: { ...content, short_name: "BBA (test)" }, reason: "Test", version: null });
  await assert.rejects(saveCatalogDraft(db, admin.id, "course", id, { content, version: null }), (error: CmsError) => error.status === 409); checks++;
  await db.query("savepoint s1");
  eq(await publishCatalogRecord(db, admin.id, "course", id, { version: saved.version }), "updated", "draft published");
  eq((await liveRecord(db, "course", id))!.short_name, "BBA (test)", "live record updated");
  ok(!(await catalogDraft(db, "course", id)), "draft removed after publish");
  const applied = (await db.query("select id, status from catalog_revision where entity_id=$1 order by created_at desc limit 1", [id])).rows[0];
  eq(applied.status, "APPLIED", "publish is in history");
  // Restore the previous version as a draft.
  const previous = (await db.query("select id from catalog_revision where entity_id=$1 and status='APPLIED' order by created_at desc offset 1 limit 1", [id])).rows[0];
  if (previous) { await restoreCatalogVersion(db, admin.id, previous.id); ok(await catalogDraft(db, "course", id), "restore makes a draft"); }
  await db.query("rollback to savepoint s1");

  // Discard keeps the draft in history.
  await discardCatalogDraft(db, admin.id, "course", id);
  eq((await db.query("select status from catalog_revision where entity_id=$1 order by created_at desc limit 1", [id])).rows[0].status, "DISCARDED", "discarded draft kept in history");

  // An incomplete draft can't be published; a draft that breaks the published catalog is refused.
  await saveCatalogDraft(db, admin.id, "course", id, { content: { ...content, name: "" }, version: null });
  await db.query("savepoint s2");
  await assert.rejects(publishCatalogRecord(db, admin.id, "course", id), (error: CmsError) => error.status === 400 && error.details.some(detail => detail.startsWith("name"))); checks++;
  await db.query("rollback to savepoint s2");
  await discardCatalogDraft(db, admin.id, "course", id);
  await saveCatalogDraft(db, admin.id, "course", id, { content: { ...content, fee_inr: null }, version: null });
  await db.query("savepoint s3");
  await assert.rejects(publishCatalogRecord(db, admin.id, "course", id), (error: Error) => error.constructor.name === "CatalogValidationError"); checks++;
  await db.query("rollback to savepoint s3");
  await discardCatalogDraft(db, admin.id, "course", id);
  await db.query("delete from catalog_revision where entity_id=$1 and status='DISCARDED' and created_at > now() - interval '1 minute'", [id]);

  // Preview: one unfinished draft doesn't block previewing other records.
  await saveCatalogDraft(db, admin.id, "course", id, { content: { ...content, name: "" }, version: null });
  const whole = await loadPreviewSnapshot(db);
  ok(!whole.snapshot, "an incomplete draft breaks the all-drafts preview");
  const other = await loadPreviewSnapshot(db, { type: "course", id: "mba-muj" });
  ok(other.snapshot && !("previewFailed" in other) && other.snapshot.courses.find(course => course.id === id)?.name === content.name, "other records preview with this course's live content");
  const self = await loadPreviewSnapshot(db, { type: "course", id });
  ok("previewFailed" in self && self.snapshot && self.issues.some(issue => issue.field === "name"), "the incomplete record reports its own problem and shows live content");
  await discardCatalogDraft(db, admin.id, "course", id);
  await db.query("delete from catalog_revision where entity_id=$1 and status='DISCARDED' and created_at > now() - interval '1 minute'", [id]);

  // Mark verified on the live record (no draft) stamps the public date.
  await markVerified(db, admin.id, id, "fees", {});
  const after = (await liveRecord(db, "course", id))!;
  eq((after.data as any).feeReview.checkedAt, todayInIndia(), "fees checked date is today");
  const checksMap = await factChecks(db, "course", [id]);
  eq(factStatus(revisionContent("course", after), "fees", checksMap.get(`${id}:fees`) || null).state, "verified", "fees now Verified");
  // A draft that changes the fee is verified in the draft only.
  const liveNow = revisionContent("course", after) as any;
  await saveCatalogDraft(db, admin.id, "course", id, { content: { ...liveNow, fee_inr: liveNow.fee_inr + 1000 }, version: null });
  const verifyDraft = await markVerified(db, admin.id, id, "fees", {});
  ok(verifyDraft.inDraft, "a changed fee is verified in its draft");
  eq((await liveRecord(db, "course", id))!.fee_inr, liveNow.fee_inr, "live fee unchanged until Publish");
  await discardCatalogDraft(db, admin.id, "course", id);

  // Bulk: preview, publish a draft, unpublish refused when it would break the catalog.
  await saveCatalogDraft(db, admin.id, "course", "bca-muj", { content: { ...revisionContent("course", (await liveRecord(db, "course", "bca-muj"))!), short_name: "BCA (bulk)" }, version: null });
  const plans = await planBulk(db, "publish", [{ kind: "course", id: "bca-muj" }, { kind: "course", id: "mca-muj" }]);
  ok(plans[0].will && !plans[0].skip, "draft course will publish");
  ok(plans[1].skip, "course without a draft is skipped");
  const results = await runBulk(db, admin.id, "publish", [{ kind: "course", id: "bca-muj" }, { kind: "course", id: "mca-muj" }]);
  eq(results.map(result => result.ok), [true, false], "bulk publish result per item");
  const unpublish = await runBulk(db, admin.id, "unpublish", [{ kind: "university", id: "muj" }]);
  ok(!unpublish[0].ok && /published page incomplete|university/i.test(unpublish[0].message), "unpublishing a university with live courses is refused");
  eq((await liveRecord(db, "university", "muj"))!.is_published, true, "university still live");
  const verifyPlan = await planBulk(db, "verify", [{ kind: "course", id: "mba-smu" }]);
  ok(verifyPlan[0].blocks?.includes("fees"), "bulk verify plans the fees block");

  // Fees sheet: export, change one fee, preview, import as a draft.
  const csv = await exportFactsCsv(db);
  const rows = parseCsv(csv);
  eq(rows.length, 1 + Number((await db.query("select count(*) from course")).rows[0].count), "one sheet row per course");
  const header = rows[0];
  const line = rows.findIndex(cells => cells[0] === "mcom-muj");
  const feeColumn = header.indexOf("application_fee");
  rows[line][feeColumn] = "₹600 (test)";
  const edited = rows.map(cells => cells.map(cell => /[",\n]/.test(cell) ? `"${cell.replace(/"/g, "\"\"")}"` : cell).join(",")).join("\n");
  const preview = await planFactsImport(db, edited);
  const changed = preview.results.filter(result => result.changes.length);
  eq(changed.map(result => [result.courseId, result.changes.map(change => change.column)]), [["mcom-muj", ["application_fee"]]], "only the edited cell is a change");
  await importFactsCsv(db, admin.id, edited, ["mcom-muj"]);
  eq(((await catalogDraft(db, "course", "mcom-muj"))!.proposed_content.data as any).applicationFee, "₹600 (test)", "import saved a draft");

  // Articles: one shared draft, publish puts it live.
  const article = (await db.query<{ id: string; content: any }>("select id, content from article where content is not null order by created_at limit 1")).rows[0];
  if (article) {
    await discardDraft(db, admin.id, article.id);
    await saveDraft(db, admin.id, article.id, { ...article.content, title: `${article.content.title} (test)` }, "");
    ok(await openDraft(db, article.id), "article draft saved");
    await publishDraft(db, admin.id, article.id);
    eq((await db.query("select content->>'title' as title, status from article where id=$1", [article.id])).rows[0], { title: `${article.content.title} (test)`, status: "PUBLISHED" }, "article draft published");
  }
  console.log(`PASS ${checks} one-person CMS checks (drafts, merge, publish, verify, bulk, fees sheet, articles); all database changes rolled back`);
} finally {
  await db.query("rollback").catch(() => {});
  db.release();
  await pool.end();
}
