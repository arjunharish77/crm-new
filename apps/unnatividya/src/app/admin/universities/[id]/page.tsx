import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { CmsCatalogHistory } from "@/components/cms-catalog-history";
import { CmsRecordEditor } from "@/components/cms-record-editor";
import { getAdminSession } from "@/lib/admin-auth";
import { revisionContent } from "@/lib/catalog-revisions";
import { isLive, mergeDraft } from "@/lib/cms-catalog";
import { query } from "@/lib/db";

export const metadata: Metadata = { title: "Edit university", robots: { index: false, follow: false, nocache: true } };
export const dynamic = "force-dynamic";

type DraftRow = { proposed_content: Record<string, unknown>; base_snapshot: Record<string, unknown>; version: number; reason: string; updated_at: string; updated_by: string | null };

// One page per university (plan Q5, Q9): Overview, FAQs and scholarships, Sources, History.
export default async function EditUniversityPage({ params }: { params: Promise<{ id: string }> }) {
  if (!await getAdminSession()) redirect("/admin/login");
  const { id } = await params;
  const live = (await query<{ snapshot: Record<string, unknown> }>("select to_jsonb(t) as snapshot from university t where id=$1", [id])).rows[0]?.snapshot;
  if (!live) notFound();
  const draftRow = (await query<DraftRow>("select d.proposed_content, d.base_snapshot, d.version, d.reason, d.updated_at, u.name as updated_by from catalog_working_draft d left join cms_user u on u.id=d.created_by where d.entity_type='university' and d.entity_id=$1", [id])).rows[0] || null;
  const liveContent = revisionContent("university", live);
  // The draft is shown merged onto the live record; saving rebases it (see saveCatalogDraft).
  const merged = draftRow ? mergeDraft("university", draftRow.base_snapshot, draftRow.proposed_content, live) : null;
  const conflicts = merged?.conflicts || [];
  const working = merged?.content || liveContent;
  return <section className="admin-shell"><div className="container">
    <CmsRecordEditor entityType="university" entityId={id} name={String(working.name || live.name)} isLive={isLive(live)} publicPath={`/universities/${live.slug}`}
      liveContent={liveContent} conflicts={conflicts}
      liveUpdatedAt={String(live.updated_at)} draft={draftRow ? { content: working, version: draftRow.version, reason: draftRow.reason, updatedAt: new Date(draftRow.updated_at).toISOString(), updatedBy: draftRow.updated_by } : null}
      technicalData={JSON.stringify(live, null, 2)}
      history={<CmsCatalogHistory entityType="university" entityId={id} />} />
  </div></section>;
}
