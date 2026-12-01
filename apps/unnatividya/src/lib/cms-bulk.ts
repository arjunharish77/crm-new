import type { PoolClient } from "pg";
import { z } from "zod";
import { discardDraft, openDraft, publishDraft, setArticleStatus, type ArticleRow } from "@/lib/article-revisions";
import { editorialChanges } from "@/lib/catalog-editor";
import { revisionContent, revisionContentSchemas, type CatalogEntityType } from "@/lib/catalog-revisions";
import { validatePublishedCatalog, CatalogValidationError } from "@/lib/catalog-write";
import { catalogDraft, CmsError, discardCatalogDraft, isLive, liveRecord, publishableContent, publishCatalogRecord, unpublishCatalogRecord, validationDetails, type Db } from "@/lib/cms-catalog";
import { blockHasFacts, blockSourceUrl, FACT_BLOCK_LABEL, FACT_BLOCKS, factChecks, factStatus, markVerified, type FactBlock } from "@/lib/cms-facts";
import { codeGuide, type GuideKind } from "@/lib/guide-cms";
import { discardGuideDraft, openGuideDraft, publishGuideDraft } from "@/lib/guide-revisions";

// Bulk actions from the lists (plan Q5, Q10). The preview and the run use the same checks; each
// item runs on its own, so one item that can't be done never blocks the others.

export const BULK_KINDS = ["course", "university", "article", "guide"] as const;
export const BULK_ACTIONS = ["publish", "unpublish", "discard", "verify"] as const;
export type BulkKind = typeof BULK_KINDS[number];
export type BulkAction = typeof BULK_ACTIONS[number];
export const bulkItemSchema = z.object({ kind: z.enum(BULK_KINDS), id: z.string().min(1).max(200) }).strict();
export type BulkItem = z.infer<typeof bulkItemSchema>;
export type BulkPlan = BulkItem & { label: string; will: string | null; skip: string | null; blocks?: FactBlock[] };
export type BulkResult = BulkItem & { label: string; ok: boolean; message: string };

export const BULK_ACTION_LABEL: Record<BulkAction, string> = { publish: "Publish", unpublish: "Unpublish", discard: "Discard drafts", verify: "Mark verified" };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

async function catalogLabel(db: Db, kind: CatalogEntityType, id: string) {
  const live = await liveRecord(db, kind, id);
  return { live, label: live ? String(live.name || id) : id };
}

async function planCatalog(db: Db, action: BulkAction, kind: CatalogEntityType, id: string): Promise<BulkPlan> {
  const { live, label } = await catalogLabel(db, kind, id);
  const base = { kind, id, label };
  if (!live) return { ...base, will: null, skip: "Not found." };
  if (action === "publish") {
    const { draft, content, conflicts } = await publishableContent(db, kind, id);
    if (conflicts.length) return { ...base, will: null, skip: `The draft and the live record both changed: ${conflicts.join(", ")}. Open it to resolve.` };
    const valid = revisionContentSchemas[kind].safeParse(content);
    if (!valid.success) return { ...base, will: null, skip: `Not complete: ${valid.error.issues.slice(0, 2).map(issue => issue.path.join(".")).join(", ")}.` };
    const changes = editorialChanges(revisionContent(kind, live), content).map(change => change.label);
    if (!isLive(live)) return { ...base, will: changes.length ? `Goes live, with ${plural(changes.length, "change")}: ${changes.slice(0, 4).join(", ")}${changes.length > 4 ? "…" : ""}.` : "Goes live." , skip: null };
    if (!draft || !changes.length) return { ...base, will: null, skip: "Nothing to publish (no draft changes)." };
    return { ...base, will: `Draft goes live: ${changes.slice(0, 4).join(", ")}${changes.length > 4 ? ` and ${changes.length - 4} more` : ""}.`, skip: null };
  }
  if (action === "unpublish") return isLive(live) ? { ...base, will: "Taken off the site (stays in the CMS).", skip: null } : { ...base, will: null, skip: "Already not live." };
  if (action === "discard") return (await catalogDraft(db, kind, id)) ? { ...base, will: "Draft discarded (kept in History).", skip: null } : { ...base, will: null, skip: "No draft." };
  if (kind !== "course") return { ...base, will: null, skip: "Only course facts are verified." };
  const draft = await catalogDraft(db, kind, id);
  const content = draft?.proposed_content || revisionContent(kind, live);
  const checks = await factChecks(db, "course", [id]);
  const blocks: FactBlock[] = [];
  const missing: string[] = [];
  for (const block of FACT_BLOCKS) {
    if (!blockHasFacts(content, block)) continue;
    if (factStatus(content, block, checks.get(`${id}:${block}`) || null).state === "verified") continue;
    if (!blockSourceUrl(content, block)) { missing.push(FACT_BLOCK_LABEL[block]); continue; }
    blocks.push(block);
  }
  if (!blocks.length) return { ...base, will: null, skip: missing.length ? `${missing.join(", ")}: add the official source link first.` : "Already verified." };
  return { ...base, blocks, will: `${blocks.map(block => FACT_BLOCK_LABEL[block]).join(", ")} marked verified${missing.length ? ` (${missing.join(", ")} need a source link)` : ""}.`, skip: null };
}

async function planArticle(db: Db, action: BulkAction, id: string): Promise<BulkPlan> {
  const article = (await db.query<ArticleRow & { draft: boolean; title: string | null }>("select a.*, a.content->>'title' as title, exists(select 1 from article_revision r where r.article_id=a.id and r.status='DRAFT') as draft from article a where id=$1", [id])).rows[0];
  const base = { kind: "article" as const, id, label: article?.title || article?.slug || id };
  if (!article) return { ...base, will: null, skip: "Not found." };
  if (action === "publish") return article.draft ? { ...base, will: article.status === "PUBLISHED" ? "Draft goes live." : "Draft goes live and the article is published.", skip: null }
    : article.status !== "PUBLISHED" && article.content ? { ...base, will: "Published again.", skip: null } : { ...base, will: null, skip: "Nothing to publish (no draft)." };
  if (action === "unpublish") return article.status === "PUBLISHED" ? { ...base, will: "Taken off the site.", skip: null } : { ...base, will: null, skip: "Already not live." };
  if (action === "discard") return article.draft ? { ...base, will: "Draft discarded (kept in History).", skip: null } : { ...base, will: null, skip: "No draft." };
  return { ...base, will: null, skip: "Articles aren't verified." };
}

async function planGuide(db: Db, action: BulkAction, id: string): Promise<BulkPlan> {
  const guide = (await db.query<{ kind: GuideKind; guide_key: string; draft: boolean }>("select g.kind, g.guide_key, exists(select 1 from guide_revision r where r.guide_id=g.id and r.status='DRAFT') as draft from guide g where id=$1", [id])).rows[0];
  const code = guide ? codeGuide(guide.kind, guide.guide_key) : null;
  const base = { kind: "guide" as const, id, label: guide ? `${code?.label || guide.guide_key} ${guide.kind === "eligibility" ? "eligibility" : "career scope"}` : id };
  if (!guide) return { ...base, will: null, skip: "Not found." };
  if (action === "publish") return guide.draft ? { ...base, will: "Draft goes live.", skip: null } : { ...base, will: null, skip: "Nothing to publish (no draft)." };
  if (action === "discard") return guide.draft ? { ...base, will: "Draft discarded (kept in History).", skip: null } : { ...base, will: null, skip: "No draft." };
  return { ...base, will: null, skip: action === "unpublish" ? "Guides are always live; edit the text instead." : "Guides aren't verified." };
}

export async function planBulk(db: Db, action: BulkAction, items: BulkItem[]) {
  const plans: BulkPlan[] = [];
  for (const item of items) {
    if (item.kind === "article") plans.push(await planArticle(db, action, item.id));
    else if (item.kind === "guide") plans.push(await planGuide(db, action, item.id));
    else plans.push(await planCatalog(db, action, item.kind, item.id));
  }
  return plans;
}

async function runOne(db: PoolClient, userId: string, action: BulkAction, plan: BulkPlan): Promise<string> {
  if (plan.kind === "article") {
    if (action === "publish") { await publishDraft(db, userId, plan.id); return "Published."; }
    if (action === "unpublish") { await setArticleStatus(db, userId, plan.id, "ARCHIVED"); return "Unpublished."; }
    if (action === "discard") { if (!(await openDraft(db, plan.id))) throw new CmsError("No draft."); await discardDraft(db, userId, plan.id); return "Draft discarded."; }
  }
  if (plan.kind === "guide") {
    if (action === "publish") { await publishGuideDraft(db, userId, plan.id); return "Published."; }
    if (action === "discard") { if (!(await openGuideDraft(db, plan.id))) throw new CmsError("No draft."); await discardGuideDraft(db, userId, plan.id); return "Draft discarded."; }
  }
  if (plan.kind === "course" || plan.kind === "university") {
    if (action === "publish") { const outcome = await publishCatalogRecord(db, userId, plan.kind, plan.id); return outcome === "published" ? "Published." : outcome === "updated" ? "Changes published." : "Nothing changed."; }
    if (action === "unpublish") { await unpublishCatalogRecord(db, userId, plan.kind, plan.id); return "Unpublished."; }
    if (action === "discard") { await discardCatalogDraft(db, userId, plan.kind, plan.id); return "Draft discarded."; }
    if (action === "verify" && plan.kind === "course") {
      for (const block of plan.blocks || []) await markVerified(db, userId, plan.id, block);
      return `${(plan.blocks || []).map(block => FACT_BLOCK_LABEL[block]).join(", ")} verified.`;
    }
  }
  throw new CmsError("This action doesn't apply here.");
}

function failureMessage(error: unknown) {
  if (error instanceof CmsError) return [error.message, ...error.details.slice(0, 2)].join(" ");
  if (error instanceof CatalogValidationError) return `Would leave a published page incomplete: ${validationDetails(error).slice(0, 2).join("; ")}`;
  if (error instanceof Error && "status" in error) return error.message;
  throw error;
}

// The caller holds a transaction. Each item runs inside a savepoint and is checked against the
// whole published catalog, so a failing item is undone on its own.
export async function runBulk(db: PoolClient, userId: string, action: BulkAction, items: BulkItem[]) {
  const plans = await planBulk(db, action, items);
  const results: BulkResult[] = [];
  for (const plan of plans) {
    const base = { kind: plan.kind, id: plan.id, label: plan.label };
    if (plan.skip) { results.push({ ...base, ok: false, message: `Skipped: ${plan.skip}` }); continue; }
    await db.query("savepoint bulk_item");
    try {
      const message = await runOne(db, userId, action, plan);
      if (plan.kind === "course" || plan.kind === "university") await validatePublishedCatalog(db);
      await db.query("release savepoint bulk_item");
      results.push({ ...base, ok: true, message });
    } catch (error) {
      await db.query("rollback to savepoint bulk_item");
      results.push({ ...base, ok: false, message: failureMessage(error) });
    }
  }
  await db.query("insert into cms_audit_log(user_id,action,entity_type,entity_id,metadata) values($1,'CMS_BULK_ACTION','cms_bulk',null,$2)",
    [userId, { action, done: results.filter(result => result.ok).map(result => `${result.kind}:${result.id}`), skipped: results.filter(result => !result.ok).length }]);
  return results;
}
