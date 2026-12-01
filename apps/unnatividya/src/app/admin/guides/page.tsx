import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { CmsBulkList, type ListRow } from "@/components/cms-bulk-list";
import { CmsDraftPill, formatWhen } from "@/components/cms-ui";
import { getAdminSession } from "@/lib/admin-auth";
import { codeGuide, type GuideKind } from "@/lib/guide-cms";
import { query } from "@/lib/db";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Guides", robots: { index: false, follow: false, nocache: true } };

const KIND: Record<GuideKind, string> = { eligibility: "Eligibility", "career-scope": "Career scope" };
type Search = Record<string, string | string[] | undefined>;

// The eligibility and career-scope guides whose text is edited in the CMS.
export default async function GuidesPage({ searchParams }: { searchParams: Promise<Search> }) {
  if (!await getAdminSession()) redirect("/admin/login");
  const params = await searchParams;
  const initial = Object.fromEntries(Object.entries(params).map(([key, value]) => [key, (Array.isArray(value) ? value[0] : value) || ""]));
  const guides = (await query<{ id: string; kind: GuideKind; guide_key: string; updated_at: string; draft_updated: string | null }>(`
    select g.id, g.kind, g.guide_key, g.updated_at, d.updated_at as draft_updated
    from guide g left join guide_revision d on d.guide_id=g.id and d.status='DRAFT' order by g.kind, g.guide_key`)).rows;
  const rows: ListRow[] = guides.map(guide => {
    const meta = codeGuide(guide.kind, guide.guide_key);
    const title = `${meta?.label || guide.guide_key} ${guide.kind === "eligibility" ? "eligibility" : "career scope"}`;
    return {
      kind: "guide", id: guide.id, title, href: `/admin/guides/${guide.id}`, subtitle: `/online-degree-guides/${meta?.slug || guide.guide_key}`,
      searchText: `${title} ${guide.guide_key}`, filters: { kind: [guide.kind], status: guide.draft_updated ? ["draft"] : ["clean"] },
      cells: [<span key="s" className="cms-pills"><span className="admin-state" data-tone="success">Live</span><CmsDraftPill draft={Boolean(guide.draft_updated)} /></span>, KIND[guide.kind], formatWhen(new Date(guide.updated_at).toISOString())],
    };
  });
  return <section className="admin-shell"><div className="container">
    <div className="admin-page-head"><div><span className="eyebrow">Content</span><h1>Guides</h1>
      <p>Open a guide to edit, preview and publish its text, or tick several drafts to publish together. New guides are added in code, after research.</p></div></div>
    {!guides.length ? <p className="admin-notice" role="status">No guides are in the CMS yet. Run <code>node scripts/sync-guides-to-db.js</code> once; until then the site shows the guides&apos; built-in text.</p> :
      <CmsBulkList rows={rows} columns={["Guide", "Status", "Type", "Last published"]} actions={["publish", "discard"]} noun={["guide", "guides"]} initial={initial}
        filters={[{ key: "kind", label: "Type", options: [{ value: "eligibility", label: "Eligibility" }, { value: "career-scope", label: "Career scope" }] }, { key: "status", label: "Status", options: [{ value: "draft", label: "Has a draft" }] }]}
        empty={<p>No guides.</p>} />}
  </div></section>;
}
