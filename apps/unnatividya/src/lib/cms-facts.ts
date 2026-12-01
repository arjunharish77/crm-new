import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { applyCatalogRevision } from "@/lib/catalog-apply";
import { revisionContent, revisionContentSchemas, type CatalogEntityType } from "@/lib/catalog-revisions";
import { catalogDraft, CmsError, liveRecord, lockCatalog, type Db } from "@/lib/cms-catalog";
import { todayInIndia } from "@/lib/source-checks";
import { amountOnPage, excerptAround, fetchOfficialSource, isOfficialSourceUrl, rupeeAmountsOnPage, SourceFetchError, type FetchedSource } from "@/lib/source-fetch";

// Fact blocks on a course (plan Q2, Q7). Each block is Verified, Needs check or Changed at source.
// Verified holds while the block still has the value that was verified and was verified within
// the last 90 days. Verification and source checks are kept in catalog_fact_check.

export const FACT_BLOCKS = ["fees", "eligibility", "curriculum"] as const;
export type FactBlock = typeof FACT_BLOCKS[number];
export const FACT_BLOCK_LABEL: Record<FactBlock, string> = { fees: "Fees", eligibility: "Eligibility", curriculum: "Curriculum" };
export const RECHECK_DAYS = 90;
const REVIEW_FIELD: Record<FactBlock, "feeReview" | "eligibilityReview" | "curriculumReview"> = { fees: "feeReview", eligibility: "eligibilityReview", curriculum: "curriculumReview" };

type Content = Record<string, unknown>;
const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const dataOf = (content: Content) => record(content.data) || {};

export function isFactBlock(value: unknown): value is FactBlock {
  return typeof value === "string" && (FACT_BLOCKS as readonly string[]).includes(value);
}

// The facts in a block, without the dates and links that verification itself writes.
export function blockValue(content: Content, block: FactBlock) {
  const data = dataOf(content);
  if (block === "fees") {
    const category = record(data.categoryFees);
    return { fee: content.fee_inr ?? null, categoryRows: category?.rows ?? null, feePlans: data.feePlans ?? null, applicationFee: data.applicationFee ?? null };
  }
  if (block === "eligibility") {
    const rules = record(data.eligibilityRules);
    const { checkedAt: _checked, sourceUrl: _source, ...ruleFacts } = rules || {};
    return { eligibility: data.eligibility ?? null, rules: rules ? ruleFacts : null };
  }
  return { curriculum: data.curriculum ?? null };
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).filter(key => (value as Content)[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${stable((value as Content)[key])}`).join(",")}}`;
  return JSON.stringify(value ?? null);
}

export function blockHash(content: Content, block: FactBlock) {
  return createHash("sha256").update(stable(blockValue(content, block))).digest("hex");
}

export function blockHasFacts(content: Content, block: FactBlock) {
  const value = blockValue(content, block);
  return Object.values(value).some(item => item !== null && !(Array.isArray(item) && !item.length) && item !== "");
}

// The official page a block is checked against.
export function blockSourceUrl(content: Content, block: FactBlock) {
  const data = dataOf(content);
  const review = record(data[REVIEW_FIELD[block]]);
  const candidates = [review?.sourceUrl, block === "fees" ? record(data.categoryFees)?.sourceUrl : block === "eligibility" ? record(data.eligibilityRules)?.sourceUrl : undefined, ...(Array.isArray(data.sourceUrls) ? data.sourceUrls : [])];
  return candidates.find((url): url is string => typeof url === "string" && /^https:\/\//.test(url)) || null;
}

export type FactCheckRow = {
  entity_type: CatalogEntityType; entity_id: string; block: FactBlock;
  verified_hash: string | null; verified_at: string | null; verified_by: string | null; verified_by_name?: string | null; verified_source_url: string | null;
  source_checked_at: string | null; source_result: "MATCH" | "DIFFERENT" | "REVIEW" | "UNREACHABLE" | null; source_url: string | null; source_findings: SourceFindings | Record<string, never>;
};
export type FactState = "verified" | "needs-check" | "changed-at-source";
export type FactStatus = { block: FactBlock; state: FactState; reason: string; verifiedAt: string | null; verifiedBy: string | null; sourceUrl: string | null; hasFacts: boolean; check: FactCheckRow | null };

const DAY = 24 * 60 * 60 * 1000;
export function daysAgo(iso: string, now = new Date()) { return Math.floor((now.getTime() - new Date(iso).getTime()) / DAY); }
function formatDay(iso: string) { return new Date(iso).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" }); }

// weeklyChangedAt: when the weekly check last saw this block's source page change.
export function factStatus(content: Content, block: FactBlock, check: FactCheckRow | null, weeklyChangedAt: string | null = null, now = new Date()): FactStatus {
  const sourceUrl = blockSourceUrl(content, block);
  const hasFacts = blockHasFacts(content, block);
  const base = { block, verifiedAt: check?.verified_at ?? null, verifiedBy: check?.verified_by_name ?? null, sourceUrl, hasFacts, check };
  const verifiedAt = check?.verified_at ? new Date(check.verified_at).getTime() : 0;
  if (check?.source_result === "DIFFERENT" && check.source_checked_at && new Date(check.source_checked_at).getTime() > verifiedAt)
    return { ...base, state: "changed-at-source", reason: `Check source on ${formatDay(check.source_checked_at)} found a difference.` };
  if (weeklyChangedAt && new Date(weeklyChangedAt).getTime() > verifiedAt)
    return { ...base, state: "changed-at-source", reason: `The official page changed (weekly check, ${formatDay(weeklyChangedAt)}).` };
  if (!hasFacts) return { ...base, state: "needs-check", reason: "Nothing entered yet." };
  if (!check?.verified_at || !check.verified_hash) return { ...base, state: "needs-check", reason: "Never verified in the CMS." };
  if (check.verified_hash !== blockHash(content, block)) return { ...base, state: "needs-check", reason: "Changed since it was verified." };
  const age = daysAgo(check.verified_at, now);
  if (age > RECHECK_DAYS) return { ...base, state: "needs-check", reason: `Verified ${age} days ago (over ${RECHECK_DAYS}).` };
  return { ...base, state: "verified", reason: `Verified ${formatDay(check.verified_at)}${check.verified_by_name ? ` by ${check.verified_by_name}` : ""}.` };
}

export async function factChecks(db: Pick<PoolClient, "query">, type: CatalogEntityType, ids?: string[]) {
  const rows = (await db.query<FactCheckRow>(`select f.*, u.name as verified_by_name from catalog_fact_check f left join cms_user u on u.id=f.verified_by
    where f.entity_type=$1 and ($2::text[] is null or f.entity_id = any($2))`, [type, ids ?? null])).rows;
  const map = new Map<string, FactCheckRow>();
  for (const row of rows) map.set(`${row.entity_id}:${row.block}`, row);
  return map;
}

// The newest weekly-check change per (course, source page), for "Changed at source".
export async function weeklySourceChanges(db: Pick<PoolClient, "query">, ids?: string[]) {
  const rows = (await db.query<{ entity_key: string; source_url: string; changed_at: string }>(`select sii.entity_key, sii.source_url, max(sii.created_at) as changed_at
    from source_import_item sii join source_import si on si.id=sii.source_import_id
    where si.metadata->>'workflow'='weekly-source-check' and sii.entity_type='course' and sii.raw_data->>'comparison'='CHANGED'
      and ($1::text[] is null or sii.entity_key = any($1))
    group by sii.entity_key, sii.source_url`, [ids ?? null])).rows;
  return new Map(rows.map(row => [`${row.entity_key} ${row.source_url}`, row.changed_at]));
}

export function courseFactStatuses(id: string, content: Content, checks: Map<string, FactCheckRow>, weekly: Map<string, string>, now = new Date()) {
  return FACT_BLOCKS.map(block => {
    const url = blockSourceUrl(content, block);
    return factStatus(content, block, checks.get(`${id}:${block}`) || null, url ? weekly.get(`${id} ${url}`) || null : null, now);
  });
}

// Mark verified: records who verified which value, from which page, and updates the block's
// "checked on" date and source link that visitors see. If the draft changed this block, the
// draft's value is the one verified and its date goes live with the draft. Otherwise the live
// record gets the new date straight away, recorded in its history.
export async function markVerified(db: PoolClient, userId: string, id: string, block: FactBlock, input: { sourceUrl?: string | null } = {}) {
  const type = "course" as const;
  await lockCatalog(db);
  const live = await liveRecord(db, type, id, true);
  if (!live) throw new CmsError("Course not found.", 404);
  const draft = await catalogDraft(db, type, id, true);
  const liveContent = revisionContent(type, live);
  const draftChangesBlock = draft ? blockHash(draft.proposed_content, block) !== blockHash(liveContent, block) : false;
  const target = draftChangesBlock ? draft!.proposed_content : liveContent;
  if (!blockHasFacts(target, block)) throw new CmsError(`There are no ${FACT_BLOCK_LABEL[block].toLowerCase()} details to verify yet.`);
  const sourceUrl = (input.sourceUrl || "").trim() || blockSourceUrl(target, block);
  if (!sourceUrl || !/^https:\/\/[^\s]+$/.test(sourceUrl)) throw new CmsError("Add the official page you checked (an https:// link) before marking this verified.");
  const today = todayInIndia();
  const stamped = stampVerified(target, block, sourceUrl, today);
  if (draftChangesBlock) {
    await db.query("update catalog_working_draft set proposed_content=$1, version=version+1, updated_at=now() where id=$2", [stamped, draft!.id]);
  } else {
    const valid = revisionContentSchemas.course.safeParse(stamped);
    if (!valid.success) throw new CmsError("Finish the course's required fields before verifying it.", 400, valid.error.issues.slice(0, 5).map(issue => `${issue.path.join(".")}: ${issue.message}`));
    const revision = (await db.query<{ id: string }>("insert into catalog_revision(entity_type,entity_id,base_snapshot,proposed_content,reason,created_by) values($1,$2,$3,$4,$5,$6) returning id",
      [type, id, live, stamped, `${FACT_BLOCK_LABEL[block]} marked verified against ${sourceUrl}.`, userId])).rows[0];
    await applyCatalogRevision(db, revision.id, userId, "Marked verified.", { metadata: { cms: "verify", block } });
  }
  await db.query(`insert into catalog_fact_check(entity_type,entity_id,block,verified_hash,verified_at,verified_by,verified_source_url,updated_at)
    values($1,$2,$3,$4,now(),$5,$6,now())
    on conflict (entity_type,entity_id,block) do update set verified_hash=excluded.verified_hash, verified_at=excluded.verified_at, verified_by=excluded.verified_by, verified_source_url=excluded.verified_source_url, updated_at=now()`,
  [type, id, block, blockHash(stamped, block), userId, sourceUrl]);
  await db.query("insert into cms_audit_log(user_id,action,entity_type,entity_id,metadata) values($1,'CATALOG_FACT_VERIFIED','course',$2,$3)", [userId, id, { block, sourceUrl, inDraft: draftChangesBlock }]);
  return { inDraft: draftChangesBlock, sourceUrl };
}

export function stampVerified(content: Content, block: FactBlock, sourceUrl: string, today: string): Content {
  const data = { ...dataOf(content) };
  const field = REVIEW_FIELD[block];
  const review = record(data[field]);
  data[field] = { ...(review || {}), status: "verified", checkedAt: today, sourceUrl };
  if (block === "eligibility" || block === "curriculum") data.dataQuality = { ...(record(data.dataQuality) || {}), [block]: "verified" };
  if (block === "fees" && record(data.categoryFees)) data.categoryFees = { ...record(data.categoryFees), checkedAt: today };
  if (block === "eligibility" && record(data.eligibilityRules)) data.eligibilityRules = { ...record(data.eligibilityRules), checkedAt: today };
  return { ...content, data };
}

// ---- Check source now ----

export type SourceFinding = { label: string; ours: string; found: boolean };
export type SourceFindings = { url: string; findings: SourceFinding[]; pageAmounts?: string[]; excerpt?: string; message: string };

function money(currency: string, value: number) {
  return currency === "USD" ? `US$${value.toLocaleString("en-US")}` : `₹${value.toLocaleString("en-IN")}`;
}

export function compareBlockWithPage(content: Content, block: FactBlock, page: FetchedSource): { result: "MATCH" | "DIFFERENT" | "REVIEW"; findings: SourceFindings } {
  const data = dataOf(content);
  const findings: SourceFinding[] = [];
  if (block === "fees") {
    if (typeof content.fee_inr === "number") findings.push({ label: "Total fee (Indian applicants)", ours: money("INR", content.fee_inr), found: amountOnPage(page, content.fee_inr) });
    const rows = Array.isArray(record(data.categoryFees)?.rows) ? record(data.categoryFees)!.rows as Array<Record<string, unknown>> : [];
    for (const row of rows) {
      const currency = String(row.currency || "INR");
      if (typeof row.total === "number" && !(currency === "INR" && row.total === content.fee_inr)) findings.push({ label: `${row.category} total`, ours: money(currency, row.total), found: amountOnPage(page, row.total) });
      if (typeof row.perSemester === "number") findings.push({ label: `${row.category} per semester`, ours: money(currency, row.perSemester), found: amountOnPage(page, row.perSemester) });
    }
    const missing = findings.filter(item => !item.found).length;
    const result = !findings.length ? "REVIEW" : missing ? "DIFFERENT" : "MATCH";
    return { result, findings: { url: page.url, findings, pageAmounts: rupeeAmountsOnPage(page.text),
      message: result === "MATCH" ? "Every amount we show appears on the official page." : result === "DIFFERENT" ? `${missing} of our ${findings.length} amounts don't appear on the official page. Compare them with the page before publishing or verifying.` : "There are no amounts to compare yet." } };
  }
  if (block === "eligibility") {
    const ours = String(data.eligibility || "");
    const percents = [...new Set([...ours.matchAll(/(\d{2})\s?%/g)].map(match => match[1]))];
    for (const value of percents) findings.push({ label: "Minimum marks", ours: `${value}%`, found: new RegExp(`(?<!\\d)${value}\\s?%`).test(page.text) || new RegExp(`(?<!\\d)${value}\\s?%`).test(page.html) });
    const excerpt = excerptAround(page.text, /eligib/i) || excerptAround(page.html.replace(/\\u0026/g, "&"), /eligib/i);
    const missing = findings.filter(item => !item.found).length;
    const result = !findings.length ? "REVIEW" : missing ? "DIFFERENT" : "MATCH";
    return { result, findings: { url: page.url, findings, excerpt, message: result === "MATCH" ? "The minimum marks we show appear on the official page. Read the excerpt for the rest." : result === "DIFFERENT" ? "Some minimum marks we show don't appear on the official page." : "Nothing to compare automatically. Read the page's eligibility text below." } };
  }
  const terms = Array.isArray(data.curriculum) ? data.curriculum as Array<Record<string, unknown>> : [];
  const subjects = terms.flatMap(term => Array.isArray(term.subjects) ? term.subjects.map(String) : []);
  const lower = `${page.text} ${page.html}`.toLowerCase();
  for (const subject of subjects) findings.push({ label: "Subject", ours: subject, found: lower.includes(subject.toLowerCase()) });
  const missing = findings.filter(item => !item.found).length;
  const result = !findings.length || missing > findings.length / 2 ? "REVIEW" : missing ? "DIFFERENT" : "MATCH";
  return { result, findings: { url: page.url, findings, message: result === "MATCH" ? "Every subject we list appears on the official page." : result === "DIFFERENT" ? `${missing} of ${findings.length} subjects don't appear on the official page.` : "Most subjects aren't on this page (the syllabus may be in a PDF or another tab). Check it by hand." } };
}

// Runs outside a transaction: the page fetch can take a few seconds.
export async function checkSourceNow(db: Db, userId: string, id: string, block: FactBlock, fetcher: typeof fetch = fetch) {
  const type = "course" as const;
  const live = await liveRecord(db, type, id);
  if (!live) throw new CmsError("Course not found.", 404);
  const draft = await catalogDraft(db, type, id);
  const content = draft?.proposed_content || revisionContent(type, live);
  const url = blockSourceUrl(content, block);
  if (!url) throw new CmsError("Add the official source link for this block first.");
  let result: "MATCH" | "DIFFERENT" | "REVIEW" | "UNREACHABLE";
  let findings: SourceFindings;
  if (!isOfficialSourceUrl(url)) {
    result = "UNREACHABLE";
    findings = { url, findings: [], message: "This source isn't on an official university site that can be checked automatically. Open it and check by hand." };
  } else {
    try {
      const page = await fetchOfficialSource(url, fetcher);
      ({ result, findings } = compareBlockWithPage(content, block, page));
    } catch (error) {
      if (!(error instanceof SourceFetchError)) throw error;
      result = "UNREACHABLE";
      findings = { url, findings: [], message: error.message };
    }
  }
  await db.query(`insert into catalog_fact_check(entity_type,entity_id,block,source_checked_at,source_result,source_url,source_findings,updated_at)
    values($1,$2,$3,now(),$4,$5,$6,now())
    on conflict (entity_type,entity_id,block) do update set source_checked_at=now(), source_result=excluded.source_result, source_url=excluded.source_url, source_findings=excluded.source_findings, updated_at=now()`,
  [type, id, block, result, url, findings]);
  await db.query("insert into cms_audit_log(user_id,action,entity_type,entity_id,metadata) values($1,'CATALOG_SOURCE_CHECKED','course',$2,$3)", [userId, id, { block, result, url }]);
  return { result, findings };
}
