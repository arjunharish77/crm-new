import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { ArticleEditor } from "@/components/article-editor";
import { ArticleStatusButton, RestoreRevisionButton, UnscheduleButton } from "@/components/article-review-actions";
import { getAdminSession } from "@/lib/admin-auth";
import { AdminState, statusTone } from "@/components/admin-state";
import type { ArticleRevisionRow, ArticleRow } from "@/lib/article-revisions";
import { query } from "@/lib/db";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Edit article", robots: { index: false, follow: false, nocache: true } };

const REVISION_STATUS: Record<ArticleRevisionRow["status"], string> = { DRAFT: "Draft", NEEDS_REVIEW: "Scheduled", APPLIED: "Published", REJECTED: "Sent back (old review step)", DISCARDED: "Discarded draft" };
const when = (value: string | null) => value ? new Date(value).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" }) : "";

export default async function ArticleAdminPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await getAdminSession();
  if (!session) redirect("/admin/login");
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) notFound();
  const article = (await query<ArticleRow>("select * from article where id=$1", [id])).rows[0];
  if (!article) notFound();
  const revisions = (await query<ArticleRevisionRow & { author: string | null; reviewer: string | null }>(`select r.*, a.name as author, v.name as reviewer from article_revision r
    left join cms_user a on a.id=r.created_by left join cms_user v on v.id=r.reviewed_by where r.article_id=$1 order by r.created_at desc limit 50`, [id])).rows;
  const myDraft = revisions.find(r => r.status === "DRAFT");
  const scheduled = revisions.filter(r => r.status === "NEEDS_REVIEW" && r.scheduled_for);
  const starting = myDraft?.content || article.content || revisions[0]?.content;
  if (!starting) notFound();
  const stale = myDraft && JSON.stringify(myDraft.base_content ?? null) !== JSON.stringify(article.content ?? null);
  return <section className="admin-shell"><div className="container">
    <div className="admin-page-head"><div><span className="eyebrow">Articles</span><h1>{starting.title || article.slug}</h1>
      <p>/blog/{article.slug} · {article.status === "PUBLISHED" ? "Published" : article.status === "ARCHIVED" ? "Unpublished" : "Not published yet"}
        {article.status === "PUBLISHED" ? <> · <Link href={`/blog/${article.slug}`} target="_blank">View live</Link></> : null}</p></div>
      {article.content && article.status !== "DRAFT" ? <ArticleStatusButton articleId={article.id} status={article.status} /> : null}
    </div>

    {scheduled.map(revision => <p key={revision.id} className="admin-notice article-schedule-state" role="status">
      <span>Scheduled to go live on <strong>{when(revision.scheduled_for ?? null)}</strong> (India time). <a href={`/admin/articles/${article.id}/preview?revision=${revision.id}`} target="_blank" rel="noopener noreferrer">Preview it</a></span>
      <UnscheduleButton revisionId={revision.id} />
    </p>)}
    {myDraft?.schedule_error ? <p className="admin-error" role="alert">Scheduled publishing didn&apos;t happen: {myDraft.schedule_error} The change is back in the draft below.</p> : null}

    <section aria-labelledby="editor-heading">
      <h2 id="editor-heading">{myDraft ? "Draft" : "Edit"}</h2>
      {stale ? <p className="admin-error" role="alert">The live article changed after this draft was started, so publishing it is refused. Restore the latest published version as the draft below, then redo the edits.</p> : null}
      <p>{myDraft ? `Draft saved ${when(myDraft.updated_at)}${myDraft.author ? ` by ${myDraft.author}` : ""}. It's private until you publish.` : "Edits start from the live version and stay private until you publish."}</p>
      <ArticleEditor key={myDraft?.updated_at || "live"} articleId={article.id} slug={article.slug} initial={starting} initialReason={myDraft?.reason || ""} hasDraft={Boolean(myDraft)} />
    </section>

    <section className="card admin-section-gap admin-history-card" aria-labelledby="history-heading">
      <h2 id="history-heading">History</h2>
      <table className="checklist-table">
        <caption className="sr-only">Revisions, newest first</caption>
        <thead><tr><th scope="col">Change</th><th scope="col">Status</th><th scope="col">By</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
        <tbody>{revisions.map(revision => <tr key={revision.id}>
          <th scope="row">{revision.reason || "No description"}<small>{when(revision.created_at)}</small></th>
          <td><AdminState tone={statusTone(revision.status)}>{REVISION_STATUS[revision.status]}</AdminState>{revision.status === "NEEDS_REVIEW" && revision.scheduled_for ? <small>Scheduled for {when(revision.scheduled_for)}</small> : null}{revision.review_note ? <small>{revision.reviewer ? `${revision.reviewer}: ` : ""}{revision.review_note}</small> : null}</td>
          <td>{revision.author || "Migration"}</td>
          <td><a href={`/admin/articles/${article.id}/preview?revision=${revision.id}`} target="_blank" rel="noopener noreferrer">Preview</a>{" "}
            {revision.status === "APPLIED" || revision.status === "DISCARDED" ? <RestoreRevisionButton revisionId={revision.id} replacesDraft={Boolean(myDraft)} /> : null}</td>
        </tr>)}</tbody>
      </table>
    </section>
  </div></section>;
}
