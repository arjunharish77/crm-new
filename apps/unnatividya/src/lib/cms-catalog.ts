import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { applyCatalogRevision, CATALOG_LOCK } from "@/lib/catalog-apply";
import { revisionColumns, revisionContent, revisionContentSchemas, type CatalogEntityType, type CatalogRevision } from "@/lib/catalog-revisions";
import type { CatalogWorkingDraft } from "@/lib/catalog-working-drafts";
import { validatePublishedCatalog, type CatalogValidationError } from "@/lib/catalog-write";

// One-person CMS (plan Q5): each course and university has at most one draft, shared by every
// administrator. Save draft keeps it private, Publish puts it live, Discard drops it. Every
// publish is recorded as a catalog revision, so History and Restore keep working.

export class CmsError extends Error {
  constructor(message: string, public status = 400, public details: string[] = []) { super(message); }
}

export const PUBLISH_NOTE = "Published from the CMS.";

// Plain-language lines for the catalog checks that guard every publish.
export function validationDetails(error: CatalogValidationError) {
  return error.issues.slice(0, 8).map(issue => `${issue.entityType === "catalog" ? "Catalog" : issue.entityId} · ${issue.field}: ${issue.message}`);
}
// Reads work on a pool or a transaction's client.
export type Db = Pick<PoolClient, "query">;
type Snapshot = Record<string, unknown>;

export async function lockCatalog(db: PoolClient) {
  await db.query("select pg_advisory_xact_lock($1)", [CATALOG_LOCK]);
}

export async function liveRecord(db: Db, type: CatalogEntityType, id: string, lock = false) {
  return (await db.query<{ snapshot: Snapshot }>(`select to_jsonb(t) as snapshot from ${type} t where id=$1${lock ? " for update" : ""}`, [id])).rows[0]?.snapshot || null;
}

export async function catalogDraft(db: Db, type: CatalogEntityType, id: string, lock = false) {
  return (await db.query<CatalogWorkingDraft & { updated_at: string; created_by: string | null }>(`select * from catalog_working_draft where entity_type=$1 and entity_id=$2${lock ? " for update" : ""}`, [type, id])).rows[0] || null;
}

export function isLive(snapshot: Snapshot) {
  return snapshot.status === "PUBLISHED" && snapshot.is_published === true;
}

// Fields compared one by one: every record column, and each key inside `data` on its own.
function fields(value: Snapshot) {
  const out = new Map<string, unknown>();
  for (const [key, item] of Object.entries(value)) {
    if (key === "data" && item && typeof item === "object" && !Array.isArray(item)) {
      for (const [nested, inner] of Object.entries(item as Snapshot)) out.set(`data.${nested}`, inner);
    } else out.set(key, item);
  }
  return out;
}

function unflatten(map: Map<string, unknown>) {
  const out: Snapshot = { data: {} };
  for (const [key, value] of map) {
    if (value === undefined) continue;
    if (key.startsWith("data.")) (out.data as Snapshot)[key.slice(5)] = value;
    else out[key] = value;
  }
  return out;
}

// A three-way merge of a draft onto the live record. A field the draft didn't change takes the
// live value; a field only the draft changed keeps the draft's value. A field both changed, to
// different values, is a conflict that the administrator resolves.
export function mergeDraft(type: CatalogEntityType, base: Snapshot, draft: Snapshot, live: Snapshot) {
  const before = fields(revisionContent(type, base)), mine = fields(draft), theirs = fields(revisionContent(type, live));
  const merged = new Map<string, unknown>();
  const conflicts: string[] = [];
  for (const key of new Set([...before.keys(), ...mine.keys(), ...theirs.keys()])) {
    const b = before.get(key), m = mine.get(key), t = theirs.get(key);
    if (isDeepStrictEqual(m, b)) merged.set(key, t);
    else if (isDeepStrictEqual(t, b) || isDeepStrictEqual(m, t)) merged.set(key, m);
    else { conflicts.push(key); merged.set(key, m); }
  }
  return { content: unflatten(merged), conflicts };
}

const draftShape = z.object({ data: z.record(z.string(), z.unknown()) }).passthrough();

// Saving accepts unfinished content; only the known record fields are kept.
function draftContent(type: CatalogEntityType, content: unknown) {
  const parsed = draftShape.safeParse(content);
  if (!parsed.success) throw new CmsError("The draft must have its fields and a data section.");
  const allowed = new Set(revisionColumns[type]);
  const unknown = Object.keys(parsed.data).filter(key => !allowed.has(key));
  if (unknown.length) throw new CmsError(`These fields can't be saved in a draft: ${unknown.join(", ")}.`);
  return parsed.data as Snapshot;
}

async function audit(db: PoolClient, userId: string, action: string, type: CatalogEntityType, id: string, metadata: Snapshot = {}) {
  await db.query("insert into cms_audit_log(user_id,action,entity_type,entity_id,metadata) values($1,$2,$3,$4,$5)", [userId, action, type, id, metadata]);
}

async function keepInHistory(db: PoolClient, draft: CatalogWorkingDraft & { created_by: string | null }, note: string) {
  await db.query(`insert into catalog_revision(entity_type,entity_id,base_snapshot,proposed_content,reason,status,created_by,review_note,reviewed_at)
    values($1,$2,$3,$4,$5,'DISCARDED',$6,$7,now())`, [draft.entity_type, draft.entity_id, draft.base_snapshot, draft.proposed_content, draft.reason || "Draft", draft.created_by, note]);
}

// The editor shows the draft already merged onto the live record, so a save is based on the live
// record as it is now. liveSeen (the live record's updated_at when the page was opened) stops a
// stale tab from quietly undoing a newer live change.
export async function saveCatalogDraft(db: PoolClient, userId: string, type: CatalogEntityType, id: string, input: { content: unknown; reason?: string; version: number | null; liveSeen?: string }) {
  const content = draftContent(type, input.content);
  const live = await liveRecord(db, type, id, true);
  if (!live) throw new CmsError("Record not found.", 404);
  const draft = await catalogDraft(db, type, id, true);
  if ((draft?.version ?? null) !== input.version) throw new CmsError("This draft was changed in another tab or window. Reload the page before saving; your text here has not been saved.", 409);
  if (input.liveSeen !== undefined && String(live.updated_at) !== input.liveSeen) throw new CmsError("The live page changed after you opened it (a publish or Mark verified elsewhere). Copy any text you need, then reload to continue from the latest version.", 409);
  const reason = (input.reason ?? draft?.reason ?? "").trim().slice(0, 2000);
  const saved = draft
    ? (await db.query<CatalogWorkingDraft>("update catalog_working_draft set proposed_content=$1, reason=$2, created_by=$3, base_snapshot=$5, version=version+1, updated_at=now() where id=$4 returning *", [content, reason, userId, draft.id, input.liveSeen !== undefined ? live : draft.base_snapshot])).rows[0]
    : (await db.query<CatalogWorkingDraft>("insert into catalog_working_draft(entity_type,entity_id,created_by,base_snapshot,proposed_content,reason) values($1,$2,$3,$4,$5,$6) returning *", [type, id, userId, live, content, reason])).rows[0];
  await audit(db, userId, "CATALOG_DRAFT_SAVED", type, id, { version: saved.version });
  return saved;
}

export async function discardCatalogDraft(db: PoolClient, userId: string, type: CatalogEntityType, id: string, version?: number | null) {
  const draft = await catalogDraft(db, type, id, true);
  if (!draft) throw new CmsError("There is no draft to discard.", 404);
  if (version !== undefined && version !== null && draft.version !== version) throw new CmsError("This draft was changed in another tab or window. Reload the page first.", 409);
  await keepInHistory(db, draft, "Draft discarded. Its content is kept here.");
  await db.query("delete from catalog_working_draft where id=$1", [draft.id]);
  await audit(db, userId, "CATALOG_DRAFT_DISCARDED", type, id);
}

// The content a Publish would put live now: the draft merged onto the live record.
export async function publishableContent(db: Db, type: CatalogEntityType, id: string, lock = false) {
  const live = await liveRecord(db, type, id, lock);
  if (!live) throw new CmsError("Record not found.", 404);
  const draft = await catalogDraft(db, type, id, lock);
  const merged = draft ? mergeDraft(type, draft.base_snapshot, draft.proposed_content, live) : { content: revisionContent(type, live), conflicts: [] };
  return { live, draft, ...merged };
}

function contentIssues(type: CatalogEntityType, content: Snapshot) {
  const parsed = revisionContentSchemas[type].safeParse(content);
  return parsed.success ? { data: parsed.data as Snapshot, issues: [] } : { data: null, issues: parsed.error.issues.map(issue => `${issue.path.join(".") || "content"}: ${issue.message}`) };
}

export type PublishOutcome = "published" | "updated" | "unchanged";

// Publish: the draft (if any) goes live, and a record that isn't live yet is published. The caller
// holds a transaction; this takes the catalog lock and validates the whole published catalog.
export async function publishCatalogRecord(db: PoolClient, userId: string, type: CatalogEntityType, id: string, options: { version?: number | null; note?: string; validate?: boolean } = {}): Promise<PublishOutcome> {
  await lockCatalog(db);
  const { live, draft, content, conflicts } = await publishableContent(db, type, id, true);
  if (options.version !== undefined && (draft?.version ?? null) !== options.version) throw new CmsError("This draft was changed in another tab or window. Reload the page before publishing.", 409);
  if (conflicts.length) throw new CmsError("The live record and this draft both changed the same fields since the draft was started. Open the draft, check these fields and save it again before publishing.", 409, conflicts);
  const { data, issues } = contentIssues(type, content);
  if (!data) throw new CmsError("Some fields aren't complete yet.", 400, issues);
  const changed = !isDeepStrictEqual(revisionContent(type, live), data);
  const wasLive = isLive(live);
  if (changed) {
    const reason = draft?.reason?.trim() || options.note || PUBLISH_NOTE;
    const revision = (await db.query<{ id: string }>("insert into catalog_revision(entity_type,entity_id,base_snapshot,proposed_content,reason,created_by) values($1,$2,$3,$4,$5,$6) returning id", [type, id, live, data, reason, userId])).rows[0];
    await applyCatalogRevision(db, revision.id, userId, options.note || PUBLISH_NOTE, { validate: false, metadata: { cms: "publish" } });
  }
  if (!wasLive) await db.query(`update ${type} set status='PUBLISHED', is_published=true, updated_at=now() where id=$1`, [id]);
  if (draft) await db.query("delete from catalog_working_draft where id=$1", [draft.id]);
  if (options.validate !== false) await validatePublishedCatalog(db);
  const outcome: PublishOutcome = !wasLive ? "published" : changed ? "updated" : "unchanged";
  await audit(db, userId, "CATALOG_PUBLISHED", type, id, { outcome });
  return outcome;
}

export async function unpublishCatalogRecord(db: PoolClient, userId: string, type: CatalogEntityType, id: string, options: { validate?: boolean } = {}) {
  await lockCatalog(db);
  const live = await liveRecord(db, type, id, true);
  if (!live) throw new CmsError("Record not found.", 404);
  if (!isLive(live)) return false;
  await db.query(`update ${type} set status='ARCHIVED', is_published=false, updated_at=now() where id=$1`, [id]);
  if (options.validate !== false) await validatePublishedCatalog(db);
  await audit(db, userId, "CATALOG_UNPUBLISHED", type, id);
  return true;
}

// Restore: an earlier published version becomes the draft (it is not published until Publish).
export async function restoreCatalogVersion(db: PoolClient, userId: string, revisionId: string) {
  const revision = (await db.query<CatalogRevision>("select * from catalog_revision where id=$1", [revisionId])).rows[0];
  if (!revision) throw new CmsError("Version not found.", 404);
  const type = revision.entity_type;
  const live = await liveRecord(db, type, revision.entity_id, true);
  if (!live) throw new CmsError("Record not found.", 404);
  const draft = await catalogDraft(db, type, revision.entity_id, true);
  if (draft) {
    await keepInHistory(db, draft, "Draft replaced by a restored version. Its content is kept here.");
    await db.query("delete from catalog_working_draft where id=$1", [draft.id]);
  }
  const content = revisionContent(type, revision.proposed_content);
  const reason = `Restore the version from ${new Date(revision.created_at).toISOString().slice(0, 10)}`;
  await db.query("insert into catalog_working_draft(entity_type,entity_id,created_by,base_snapshot,proposed_content,reason) values($1,$2,$3,$4,$5,$6)", [type, revision.entity_id, userId, live, content, reason]);
  await audit(db, userId, "CATALOG_VERSION_RESTORED_AS_DRAFT", type, revision.entity_id, { revisionId });
  return { type, id: revision.entity_id };
}
