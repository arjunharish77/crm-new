import { revisionContent } from "@/lib/catalog-revisions";
import { isLive, mergeDraft } from "@/lib/cms-catalog";
import { blockSourceUrl, courseFactStatuses, factChecks, weeklySourceChanges, type FactStatus } from "@/lib/cms-facts";
import { pool } from "@/lib/db";

export type CourseListItem = {
  id: string; name: string; universityId: string; universityName: string; level: string; stream: string; fee: number | null;
  live: boolean; unpublished: boolean; draft: { updatedAt: string; by: string | null } | null; facts: FactStatus[]; updatedAt: string; slug: string;
  checkBlocks: Array<"fees" | "eligibility" | "curriculum">;
};

// Every course with its draft (merged onto live) and fact statuses: the Courses list, the home
// screen and the search all read this.
export async function courseListItems(): Promise<CourseListItem[]> {
  const rows = (await pool.query<{ snapshot: Record<string, unknown>; university_name: string | null; draft_base: Record<string, unknown> | null; draft_content: Record<string, unknown> | null; draft_updated: string | null; draft_by: string | null }>(`
    select to_jsonb(c) as snapshot, u.name as university_name, d.base_snapshot as draft_base, d.proposed_content as draft_content, d.updated_at as draft_updated, du.name as draft_by
    from course c left join university u on u.id=c.university_id
    left join catalog_working_draft d on d.entity_type='course' and d.entity_id=c.id
    left join cms_user du on du.id=d.created_by
    order by u.name nulls last, c.name, c.id`)).rows;
  const [checks, weekly] = await Promise.all([factChecks(pool, "course"), weeklySourceChanges(pool)]);
  return rows.map(row => {
    const live = row.snapshot;
    const id = String(live.id);
    const content = row.draft_base && row.draft_content ? mergeDraft("course", row.draft_base, row.draft_content, live).content : revisionContent("course", live);
    const facts = courseFactStatuses(id, content, checks, weekly);
    return {
      id, name: String(content.name || live.name), universityId: String(live.university_id), universityName: row.university_name || String(live.university_id),
      level: String(content.level || live.level), stream: String(content.stream || live.stream), fee: typeof content.fee_inr === "number" ? content.fee_inr : null,
      live: isLive(live), unpublished: live.status === "ARCHIVED", draft: row.draft_updated ? { updatedAt: new Date(row.draft_updated).toISOString(), by: row.draft_by } : null,
      facts, updatedAt: String(live.updated_at), slug: String(live.slug),
      checkBlocks: facts.filter(fact => fact.hasFacts && blockSourceUrl(content, fact.block)).map(fact => fact.block),
    };
  });
}

export type UniversityListItem = { id: string; name: string; city: string; live: boolean; unpublished: boolean; draft: { updatedAt: string; by: string | null } | null; courses: number; slug: string };

export async function universityListItems(): Promise<UniversityListItem[]> {
  const rows = (await pool.query<{ snapshot: Record<string, unknown>; draft_content: Record<string, unknown> | null; draft_updated: string | null; draft_by: string | null; courses: number }>(`
    select to_jsonb(u) as snapshot, d.proposed_content as draft_content, d.updated_at as draft_updated, du.name as draft_by,
      (select count(*)::int from course c where c.university_id=u.id) as courses
    from university u left join catalog_working_draft d on d.entity_type='university' and d.entity_id=u.id
    left join cms_user du on du.id=d.created_by order by u.name`)).rows;
  return rows.map(row => ({
    id: String(row.snapshot.id), name: String(row.draft_content?.name || row.snapshot.name), city: String(row.draft_content?.city || row.snapshot.city || ""),
    live: isLive(row.snapshot), unpublished: row.snapshot.status === "ARCHIVED", draft: row.draft_updated ? { updatedAt: new Date(row.draft_updated).toISOString(), by: row.draft_by } : null,
    courses: row.courses, slug: String(row.snapshot.slug),
  }));
}
