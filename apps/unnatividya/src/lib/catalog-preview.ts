import type { PoolClient } from "pg";
import { revisionColumns, type CatalogEntityType } from "@/lib/catalog-revisions";
import { buildCatalogSnapshot, type CatalogRow } from "@/lib/catalog-snapshot";
import { mergeDraft, type Db } from "@/lib/cms-catalog";

// Preview (plan Q5): the real public pages with saved drafts merged in, and records that were never
// published shown too. Only a signed-in administrator with Draft Mode on gets this; it never feeds
// the last-good catalog that visitors fall back to.
//
// One unfinished draft must not break every preview, so there are three tries: every draft; only
// the record being previewed (named in the preview cookie) on top of the live catalog; and finally
// the live catalog alone.
export const PREVIEW_COOKIE = "uv_preview";
export type PreviewFocus = { type: CatalogEntityType; id: string };

export function previewFocusFromCookie(value: string | undefined): PreviewFocus | null {
  const match = /^(course|university):([a-z0-9-]{1,200})$/.exec(value || "");
  return match ? { type: match[1] as CatalogEntityType, id: match[2] } : null;
}

type Row = CatalogRow & { draft_base: Record<string, unknown> | null; draft_content: Record<string, unknown> | null };

async function rows(db: Db, type: CatalogEntityType) {
  return (await db.query<Row>(`select t.*, d.base_snapshot as draft_base, d.proposed_content as draft_content
    from ${type} t left join catalog_working_draft d on d.entity_type=$1 and d.entity_id=t.id
    where t.status <> 'ARCHIVED' order by t.id`, [type])).rows;
}

function asPreview(type: CatalogEntityType, row: Row, withDraft: boolean): CatalogRow {
  const { draft_base, draft_content, ...record } = row;
  const merged = withDraft && draft_base && draft_content ? mergeDraft(type, draft_base, draft_content, record).content : null;
  const columns = merged ? Object.fromEntries(revisionColumns[type].map(key => [key, merged[key]])) : {};
  return { ...record, ...columns, status: "PUBLISHED", is_published: true } as CatalogRow;
}

const isLiveRow = (row: Row) => row.status === "PUBLISHED" && row.is_published === true;

export async function loadPreviewSnapshot(db: Db | PoolClient, focus: PreviewFocus | null = null) {
  const universities = await rows(db, "university");
  const courses = await rows(db, "course");
  const build = (include: (type: CatalogEntityType, row: Row) => "live" | "draft" | null) => buildCatalogSnapshot(
    universities.flatMap(row => { const mode = include("university", row); return mode ? [asPreview("university", row, mode === "draft")] : []; }),
    courses.flatMap(row => { const mode = include("course", row); return mode ? [asPreview("course", row, mode === "draft")] : []; }),
  );
  const everything = build(() => "draft");
  if (everything.snapshot || !focus) return everything;
  const isFocus = (type: CatalogEntityType, row: Row) => type === focus.type && row.id === focus.id;
  const focused = build((type, row) => isFocus(type, row) ? "draft" : isLiveRow(row) ? "live" : null);
  if (focused.snapshot) return focused;
  // The previewed record itself doesn't validate: report its problems, show the live catalog.
  const live = build((_type, row) => isLiveRow(row) ? "live" : null);
  return { snapshot: live.snapshot, issues: focused.issues, previewFailed: true as const };
}
