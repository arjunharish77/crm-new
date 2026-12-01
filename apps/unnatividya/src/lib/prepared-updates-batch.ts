import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import preparedFeesJson from "@/data/prepared-category-fees.json";
import preparedCorrectionsJson from "@/data/prepared-fee-corrections.json";
import preparedEligibilityJson from "@/data/prepared-eligibility-drafts.json";
import preparedRulesJson from "@/data/prepared-eligibility-rules.json";
import eligibilityIssues from "@/data/eligibility-review-issues.json";
import { revisionContent, revisionContentSchemas } from "@/lib/catalog-revisions";
import { loadPreparedCategoryFees, type PreparedCategoryFees } from "@/lib/prepared-category-fees";
import { loadPreparedFeeCorrection, type PreparedFeeCorrection } from "@/lib/prepared-fee-correction";
import { loadPreparedEligibility, type PreparedEligibility } from "@/lib/prepared-eligibility";
import { loadPreparedEligibilityRules, type PreparedEligibilityRules } from "@/lib/prepared-eligibility-rules";

// Facts plan wave 1 (November 2026): one batch stages every prepared, source-checked fact for a
// course as a single catalog revision: the Indian fee correction, the applicant-category fee table,
// the eligibility text and the checker rules. Staging is private; the administrator then checks the
// revisions and publishes them with the bulk publish action.

const fees = preparedFeesJson as PreparedCategoryFees[];
const corrections = preparedCorrectionsJson as PreparedFeeCorrection[];
const eligibility = preparedEligibilityJson as PreparedEligibility[];
const rules = preparedRulesJson as unknown as PreparedEligibilityRules[];

export const PREPARED_CHECKED_AT = [...fees.map(item => item.categoryFees.checkedAt), ...eligibility.map(item => item.checkedAt)].sort().at(-1) || "";

export type PreparedUpdateItem = {
  courseId: string;
  name: string;
  sourceUrl: string | null;
  changes: string[];
  held: string[];
  reason: string | null;
};

type Content = Record<string, unknown>;
type Data = Record<string, unknown>;
type CourseRecord = { id: string; name: string; status: string; is_published: boolean; snapshot: Record<string, unknown> };

export class PreparedUpdatesChangedError extends Error {}

const rupees = (amount: number) => `₹${amount.toLocaleString("en-IN")}`;
// Key order doesn't matter: Postgres jsonb stores object keys in its own order.
const same = (a: unknown, b: unknown) => isDeepStrictEqual(a ?? null, b ?? null);
const dataOf = (content: Content) => (content.data && typeof content.data === "object" ? content.data : {}) as Data;

function feeTableIssue(draft: PreparedCategoryFees) {
  const rows = draft.categoryFees.rows;
  if (!rows.length || new Set(rows.map(row => row.category)).size !== rows.length) return "Prepared applicant categories are incomplete or repeated.";
  if (rows.some(row => !Number.isSafeInteger(row.total) || !Number.isSafeInteger(row.perSemester) || !Number.isSafeInteger(row.semesters) || row.total <= 0 || row.perSemester <= 0 || row.semesters <= 0)) return "A prepared amount is not a positive whole number.";
  if (rows.some(row => row.total !== row.perSemester * row.semesters)) return "The university's semester payments don't add up to its listed total; publish this fee table from the course's revision page after checking it.";
  if (!rows.some(row => row.category === "Indian applicants" && row.currency === "INR" && row.total === draft.expectedFee)) return "The prepared Indian fee does not match the base amount.";
  return null;
}

// The course's content with every applicable prepared item loaded, and what changed.
export function planPreparedUpdates(id: string, content: Content): { content: Content; changes: string[]; held: string[] } {
  const changes: string[] = [];
  const held: string[] = [];
  let next = content;

  const correction = corrections.find(item => item.courseId === id);
  if (correction && next.fee_inr !== correction.fee) {
    if (next.fee_inr === correction.expectedFee) {
      next = loadPreparedFeeCorrection(next, correction);
      changes.push(`Indian fee ${rupees(correction.expectedFee)} → ${rupees(correction.fee)}`);
    } else held.push(`Indian fee is ${typeof next.fee_inr === "number" ? rupees(next.fee_inr) : "missing"}, neither the old nor the prepared amount; review it on the course's revision page.`);
  }

  const table = fees.find(item => item.courseId === id);
  if (table) {
    const issue = feeTableIssue(table);
    if (issue) held.push(`Fee table: ${issue}`);
    else if (next.fee_inr !== table.expectedFee) held.push("Fee table waits for the Indian fee to match the prepared amount.");
    else {
      const before = dataOf(next).categoryFees as Data | undefined;
      const loaded = loadPreparedCategoryFees(next, table);
      const after = dataOf(loaded).categoryFees as Data;
      if (!same(before?.rows, after.rows) || !same(before?.notes, after.notes) || before?.checkedAt !== after.checkedAt) {
        next = loaded;
        changes.push(before ? "Fee table updated" : "Fee table added");
      }
    }
  }

  const issue = eligibilityIssues.find(item => item.courseId === id);
  const text = eligibility.find(item => item.courseId === id);
  if (text) {
    const loaded = loadPreparedEligibility(next, text);
    const review = dataOf(next).eligibilityReview as Data | undefined;
    if (dataOf(loaded).eligibility !== dataOf(next).eligibility || review?.checkedAt !== text.checkedAt) {
      const data = dataOf(loaded);
      const quality = (data.dataQuality && typeof data.dataQuality === "object" ? data.dataQuality : {}) as Data;
      // Checked against the official page and confirmed by the administrator when staging (plan Q2);
      // a course whose sources still conflict stays "needs review".
      next = { ...loaded, data: { ...data, dataQuality: { ...quality, eligibility: issue ? "generic" : "verified" } } };
      changes.push(issue ? "Eligibility text (sources still conflict: stays marked for review)" : "Eligibility text, marked verified");
    }
  }
  if (issue) held.push(`Eligibility: ${issue.title}`);

  const rule = rules.find(item => item.courseId === id);
  if (rule && !same(dataOf(next).eligibilityRules, rule.rules)) {
    next = loadPreparedEligibilityRules(next, rule);
    changes.push("Eligibility checker rules");
  }
  return { content: next, changes, held };
}

const preparedIds = () => [...new Set([...corrections, ...fees, ...eligibility, ...rules].map(item => item.courseId))].sort();

// Preview and staging share the same checks. A working draft or another submitted proposal is never
// silently replaced.
// Plans on top of the course's draft when it has one, so a loaded update never overwrites
// unpublished edits (one-person CMS, plan Q5).
async function workingContent(db: PoolClient, id: string, snapshot: Record<string, unknown>, lock = false) {
  const draft = (await db.query<{ proposed_content: Record<string, unknown>; version: number; reason: string }>(`select proposed_content, version, reason from catalog_working_draft where entity_type='course' and entity_id=$1${lock ? " for update" : ""}`, [id])).rows[0];
  return { content: draft ? draft.proposed_content : revisionContent("course", snapshot), draft: draft || null };
}

export async function getPreparedUpdatesPreview(db: PoolClient, lock = false): Promise<PreparedUpdateItem[]> {
  const ids = preparedIds();
  const courses = await db.query<CourseRecord>(`select id, name, status, is_published, to_jsonb(t) as snapshot from course t where id=any($1) order by id${lock ? " for update" : ""}`, [ids]);
  const byId = new Map(courses.rows.map(course => [course.id, course]));
  const items: PreparedUpdateItem[] = [];
  for (const id of ids) {
    const course = byId.get(id);
    const sourceUrl = fees.find(item => item.courseId === id)?.programUrl || eligibility.find(item => item.courseId === id)?.sourceUrl || null;
    if (!course) { items.push({ courseId: id, name: id, sourceUrl, changes: [], held: [], reason: "Course no longer exists." }); continue; }
    const { content } = await workingContent(db, id, course.snapshot, lock);
    const { changes, held } = planPreparedUpdates(id, content);
    items.push({ courseId: id, name: course.name, sourceUrl, changes, held, reason: changes.length ? null : "Up to date." });
  }
  return items;
}

// Loads every ready update into its course's draft (created if needed). Nothing goes live until
// Publish, singly or with "Publish selected".
export async function stagePreparedUpdates(db: PoolClient, adminId: string, expectedIds: string[]) {
  const preview = await getPreparedUpdatesPreview(db, true);
  const readyIds = preview.filter(item => !item.reason).map(item => item.courseId).sort();
  if (!readyIds.length || JSON.stringify(readyIds) !== JSON.stringify([...expectedIds].sort())) {
    throw new PreparedUpdatesChangedError("The list of prepared updates changed. Refresh the page before loading them.");
  }
  const staged: string[] = [];
  for (const id of readyIds) {
    const current = (await db.query<{ snapshot: Record<string, unknown> }>("select to_jsonb(t) as snapshot from course t where id=$1", [id])).rows[0].snapshot;
    const { content, draft } = await workingContent(db, id, current, true);
    const plan = planPreparedUpdates(id, content);
    const next = revisionContentSchemas.course.parse(plan.content);
    const note = `Checked against the official university sources on ${PREPARED_CHECKED_AT}: ${plan.changes.join("; ")}.`;
    if (draft) await db.query("update catalog_working_draft set proposed_content=$1, reason=$2, created_by=$3, version=version+1, updated_at=now() where entity_type='course' and entity_id=$4", [next, [draft.reason, note].filter(Boolean).join(" ").slice(0, 2000), adminId, id]);
    else await db.query("insert into catalog_working_draft(entity_type,entity_id,created_by,base_snapshot,proposed_content,reason) values('course',$1,$2,$3,$4,$5)", [id, adminId, current, next, note.slice(0, 2000)]);
    staged.push(id);
    await db.query(`insert into cms_audit_log(user_id,action,entity_type,entity_id,metadata) values($1,'CATALOG_PREPARED_UPDATES_LOADED','course',$2,$3)`,
      [adminId, id, { preparedUpdates: plan.changes }]);
  }
  return staged;
}
