import { CmsRestoreButton } from "@/components/cms-restore-button";
import { formatWhen } from "@/components/cms-ui";
import { editorialChanges, editorialDisplay } from "@/lib/catalog-editor";
import { revisionContent, type CatalogEntityType } from "@/lib/catalog-revisions";
import { query } from "@/lib/db";

type Row = { id: string; status: string; reason: string; review_note: string | null; created_at: string; reviewed_at: string | null; base_snapshot: Record<string, unknown>; proposed_content: Record<string, unknown>; author: string | null; publisher: string | null };

const STATUS: Record<string, string> = { APPLIED: "Published", DISCARDED: "Discarded draft", MOVED_TO_DRAFT: "Moved to draft", NEEDS_REVIEW: "Waiting", REJECTED: "Rejected (old review step)" };

// History tab: every published version and every discarded draft, newest first, each with what
// changed and Restore.
export async function CmsCatalogHistory({ entityType, entityId }: { entityType: CatalogEntityType; entityId: string }) {
  const rows = (await query<Row>(`select r.id, r.status, r.reason, r.review_note, r.created_at, r.reviewed_at, r.base_snapshot, r.proposed_content,
      a.name as author, p.name as publisher
    from catalog_revision r left join cms_user a on a.id=r.created_by left join cms_user p on p.id=r.reviewed_by
    where r.entity_type=$1 and r.entity_id=$2 order by coalesce(r.reviewed_at, r.created_at) desc, r.id desc limit 100`, [entityType, entityId])).rows;
  if (!rows.length) return <p>No history yet. Every publish and every discarded draft will be listed here.</p>;
  return <div className="cms-history">
    <h2>History</h2>
    <p className="admin-muted">Newest first. Restoring a version makes it the draft; nothing goes live until you publish.</p>
    <ol className="cms-history-list">{rows.map(row => {
      const changes = editorialChanges(revisionContent(entityType, row.base_snapshot), row.proposed_content);
      const when = formatWhen(new Date(row.reviewed_at || row.created_at).toISOString());
      return <li key={row.id} className="cms-history-item">
        <div className="cms-history-head">
          <span className="admin-state" data-tone={row.status === "APPLIED" ? "success" : "neutral"}>{STATUS[row.status] || row.status}</span>
          <strong>{when}</strong>
          {row.publisher || row.author ? <span className="admin-muted">by {row.publisher || row.author}</span> : null}
        </div>
        <p>{row.reason}</p>
        {row.review_note && row.status !== "APPLIED" ? <p className="admin-muted">{row.review_note}</p> : null}
        {changes.length ? <details><summary>{changes.length === 1 ? "1 change" : `${changes.length} changes`}: {changes.slice(0, 3).map(change => change.label).join(", ")}{changes.length > 3 ? "…" : ""}</summary>
          {changes.map(change => <div key={change.key} className="cms-history-change"><h4>{change.label}</h4>
            <div className="revision-diff"><div><strong>Before</strong><pre>{editorialDisplay(change.before)}</pre></div><div><strong>After</strong><pre>{editorialDisplay(change.after)}</pre></div></div>
          </div>)}
        </details> : null}
        <CmsRestoreButton url={`/api/admin/catalog-revisions/${row.id}/restore`} label={row.status === "APPLIED" ? "Restore this version as a draft" : "Restore this draft"} />
      </li>;
    })}</ol>
  </div>;
}
