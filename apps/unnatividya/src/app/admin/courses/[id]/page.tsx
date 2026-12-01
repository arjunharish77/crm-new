import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { CmsCatalogHistory } from "@/components/cms-catalog-history";
import { CmsRecordEditor } from "@/components/cms-record-editor";
import type { FactPanelData } from "@/components/cms-fact-panel";
import { EligibilityReviewNotice } from "@/components/eligibility-review-notice";
import { FeeReviewNotice } from "@/components/fee-review-notice";
import feeIssues from "@/data/fee-review-issues.json";
import { getAdminSession } from "@/lib/admin-auth";
import { revisionContent } from "@/lib/catalog-revisions";
import { getPublishedCatalog } from "@/lib/catalog-snapshot-server";
import { isLive, mergeDraft } from "@/lib/cms-catalog";
import { courseFactStatuses, FACT_BLOCK_LABEL, factChecks, weeklySourceChanges, type SourceFindings } from "@/lib/cms-facts";
import { buildCourseFaqs } from "@/lib/course-faqs";
import { pool, query } from "@/lib/db";
import { eligibilityIssueFor, preparedDraftsFor } from "@/lib/prepared-drafts";

export const metadata: Metadata = { title: "Edit course", robots: { index: false, follow: false, nocache: true } };
export const dynamic = "force-dynamic";

type DraftRow = { proposed_content: Record<string, unknown>; base_snapshot: Record<string, unknown>; version: number; reason: string; updated_at: string; updated_by: string | null };

// One page per course (plan Q5, Q9): Overview, Fees, Eligibility, Curriculum, FAQs, Sources, History.
export default async function EditCoursePage({ params }: { params: Promise<{ id: string }> }) {
  if (!await getAdminSession()) redirect("/admin/login");
  const { id } = await params;
  const live = (await query<{ snapshot: Record<string, unknown> }>("select to_jsonb(t) as snapshot from course t where id=$1", [id])).rows[0]?.snapshot;
  if (!live) notFound();
  const [draftRow, universities, checks, weekly] = await Promise.all([
    query<DraftRow>("select d.proposed_content, d.base_snapshot, d.version, d.reason, d.updated_at, u.name as updated_by from catalog_working_draft d left join cms_user u on u.id=d.created_by where d.entity_type='course' and d.entity_id=$1", [id]).then(result => result.rows[0] || null),
    query<{ id: string; name: string }>("select id, name from university order by name").then(result => result.rows),
    factChecks(pool, "course", [id]),
    weeklySourceChanges(pool, [id]),
  ]);
  const liveContent = revisionContent("course", live);
  // The draft is shown merged onto the live record; saving rebases it (see saveCatalogDraft).
  const merged = draftRow ? mergeDraft("course", draftRow.base_snapshot, draftRow.proposed_content, live) : null;
  const conflicts = merged?.conflicts || [];
  const working = merged?.content || liveContent;
  const facts: FactPanelData[] = courseFactStatuses(id, working, checks, weekly).map(status => {
    const findings = status.check?.source_findings as SourceFindings | undefined;
    return {
      block: status.block, label: FACT_BLOCK_LABEL[status.block], state: status.state, reason: status.reason, sourceUrl: status.sourceUrl, hasFacts: status.hasFacts,
      lastCheck: status.check?.source_checked_at && status.check.source_result && findings?.url ? { at: new Date(status.check.source_checked_at).toISOString(), result: status.check.source_result, message: findings.message, url: findings.url, findings: findings.findings || [], pageAmounts: findings.pageAmounts, excerpt: findings.excerpt } : null,
    };
  });
  let generatedFaqs: Array<[string, string]> = [];
  if (isLive(live)) {
    try { const course = (await getPublishedCatalog()).getCourseBySlug(id); if (course) generatedFaqs = buildCourseFaqs(course); } catch { generatedFaqs = []; }
  }
  const issue = eligibilityIssueFor(id);
  const prepared = preparedDraftsFor(id);
  return <section className="admin-shell"><div className="container">
    <CmsRecordEditor entityType="course" entityId={id} name={String(working.name || live.name)} isLive={isLive(live)} publicPath={`/courses/${live.slug}`}
      liveContent={liveContent} conflicts={conflicts} universities={universities} prepared={prepared} facts={facts} generatedFaqs={generatedFaqs}
      liveUpdatedAt={String(live.updated_at)} draft={draftRow ? { content: working, version: draftRow.version, reason: draftRow.reason, updatedAt: new Date(draftRow.updated_at).toISOString(), updatedBy: draftRow.updated_by } : null}
      technicalData={JSON.stringify(live, null, 2)}
      history={<CmsCatalogHistory entityType="course" entityId={id} />}
      notices={issue || feeIssues.some(item => item.courseId === id) ? <details className="cms-notices"><summary>Open points from the source checks</summary>
        {issue ? <EligibilityReviewNotice issue={issue} hasPreparedCorrection={Boolean(prepared.eligibilityDraft)} /> : null}<FeeReviewNotice courseId={id} />
      </details> : null} />
  </div></section>;
}
