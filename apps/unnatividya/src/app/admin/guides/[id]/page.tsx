import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { AdminState, statusTone } from "@/components/admin-state";
import { GuideEditor } from "@/components/guide-editor";
import { RestoreGuideButton } from "@/components/guide-review-actions";
import { universities } from "@/data/catalog";
import { getAdminSession } from "@/lib/admin-auth";
import { codeGuide } from "@/lib/guide-cms";
import type { GuideRevisionRow, GuideRow } from "@/lib/guide-revisions";
import { query } from "@/lib/db";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Edit guide", robots: { index: false, follow: false, nocache: true } };

const REVISION_STATUS: Record<GuideRevisionRow["status"], string> = { DRAFT: "Draft", NEEDS_REVIEW: "Publishing", APPLIED: "Published", REJECTED: "Sent back (old review step)", DISCARDED: "Discarded draft" };
const when = (value: string | null) => value ? new Date(value).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) : "";

// One guide: the editor (Save draft, Preview, Publish) and its history, as for articles.
export default async function GuideAdminPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getAdminSession();
  if (!session) redirect("/admin/login");
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) notFound();
  const guide = (await query<GuideRow>("select * from guide where id=$1", [id])).rows[0];
  const meta = guide ? codeGuide(guide.kind, guide.guide_key) : null;
  if (!guide || !meta) notFound();
  const revisions = (await query<GuideRevisionRow & { author: string | null; reviewer: string | null }>(`select r.*, a.name as author, v.name as reviewer from guide_revision r
    left join cms_user a on a.id=r.created_by left join cms_user v on v.id=r.reviewed_by where r.guide_id=$1 order by r.created_at desc limit 50`, [id])).rows;
  const myDraft = revisions.find(r => r.status === "DRAFT");
  const stale = myDraft && JSON.stringify(myDraft.base_content ?? null) !== JSON.stringify(guide.content ?? null);
  const publicPath = `/online-degree-guides/${meta.slug}`;
  const preview = (revisionId: string) => `${publicPath}?preview=${revisionId}`;
  const names = Object.fromEntries(universities.map(university => [university.id, university.name]));
  return <section className="admin-shell"><div className="container">
    <div className="admin-page-head"><div><span className="eyebrow">Guides</span><h1>{meta.label} {guide.kind === "eligibility" ? "eligibility" : "career scope"}</h1>
      <p>{publicPath} · <Link href={publicPath} target="_blank">View live</Link></p></div></div>

    <section aria-labelledby="editor-heading">
      <h2 id="editor-heading">{myDraft ? "Draft" : "Edit"}</h2>
      {stale ? <p className="admin-error" role="alert">The live guide changed after this draft was started, so publishing it is refused. Restore the latest published version as the draft below, then redo the edits.</p> : null}
      <p>{myDraft ? `Draft saved ${when(myDraft.updated_at)}${myDraft.author ? ` by ${myDraft.author}` : ""}. It's private until you publish.` : "Edits start from the live text and stay private until you publish."}</p>
      <GuideEditor key={myDraft?.updated_at || "live"} guideId={guide.id} kind={guide.kind} initial={myDraft?.content || guide.content} initialReason={myDraft?.reason || ""} universityNames={names}
        hasDraft={Boolean(myDraft)} publicPath={publicPath} />
    </section>

    <section className="card admin-section-gap admin-history-card" aria-labelledby="history-heading">
      <h2 id="history-heading">History</h2>
      <table className="checklist-table">
        <caption className="sr-only">Revisions, newest first</caption>
        <thead><tr><th scope="col">Change</th><th scope="col">Status</th><th scope="col">By</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{revisions.map(revision => <tr key={revision.id}>
          <th scope="row">{revision.reason || "No description"}<small>{when(revision.created_at)}</small></th>
          <td><AdminState tone={statusTone(revision.status)}>{REVISION_STATUS[revision.status]}</AdminState>{revision.review_note ? <small>{revision.reviewer ? `${revision.reviewer}: ` : ""}{revision.review_note}</small> : null}</td>
          <td>{revision.author || "Migration"}</td>
          <td><a href={preview(revision.id)} target="_blank" rel="noopener noreferrer">Preview</a>{" "}
            {revision.status === "APPLIED" || revision.status === "DISCARDED" ? <RestoreGuideButton revisionId={revision.id} replacesDraft={Boolean(myDraft)} /> : null}</td>
        </tr>)}</tbody>
      </table>
    </section>
  </div></section>;
}
