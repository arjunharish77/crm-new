import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { CmsBulkList, type ListRow } from "@/components/cms-bulk-list";
import { CmsDraftPill, formatWhen } from "@/components/cms-ui";
import { getAdminSession } from "@/lib/admin-auth";
import { query } from "@/lib/db";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Articles", robots: { index: false, follow: false, nocache: true } };

const STATUS: Record<string, { label: string; tone: string }> = { DRAFT: { label: "Not live", tone: "neutral" }, PUBLISHED: { label: "Live", tone: "success" }, ARCHIVED: { label: "Unpublished", tone: "neutral" } };
type Search = Record<string, string | string[] | undefined>;

export default async function ArticlesPage({ searchParams }: { searchParams: Promise<Search> }) {
  if (!await getAdminSession()) redirect("/admin/login");
  const params = await searchParams;
  const initial = Object.fromEntries(Object.entries(params).map(([key, value]) => [key, (Array.isArray(value) ? value[0] : value) || ""]));
  const articles = (await query<{ id: string; slug: string; status: string; title: string | null; category: string | null; draft_title: string | null; draft_updated: string | null; next_publish: string | null; updated_at: string }>(`
    select a.id, a.slug, a.status, a.content->>'title' as title, coalesce(d.content->>'category', a.content->>'category') as category, d.content->>'title' as draft_title, d.updated_at as draft_updated,
      (select min(scheduled_for) from article_revision r where r.article_id=a.id and r.status='NEEDS_REVIEW') as next_publish, a.updated_at
    from article a left join article_revision d on d.article_id=a.id and d.status='DRAFT'
    order by a.updated_at desc`)).rows;
  const categories = [...new Set(articles.map(article => article.category).filter((value): value is string => Boolean(value)))].sort();
  const rows: ListRow[] = articles.map(article => ({
    kind: "article", id: article.id, title: article.draft_title || article.title || article.slug, href: `/admin/articles/${article.id}`, subtitle: `/blog/${article.slug}`,
    searchText: `${article.draft_title || ""} ${article.title || ""} ${article.slug}`,
    filters: { status: [article.status === "PUBLISHED" ? "live" : article.status === "ARCHIVED" ? "unpublished" : "never", ...(article.draft_updated ? ["draft"] : []), ...(article.next_publish ? ["scheduled"] : [])], category: article.category ? [article.category] : [] },
    cells: [
      <span key="s" className="cms-pills"><span className="admin-state" data-tone={STATUS[article.status].tone}>{STATUS[article.status].label}</span><CmsDraftPill draft={Boolean(article.draft_updated)} />{article.next_publish ? <span className="admin-state" data-tone="info">Scheduled {formatWhen(new Date(article.next_publish).toISOString())}</span> : null}</span>,
      article.category || "",
      formatWhen(new Date(article.updated_at).toISOString()),
    ],
  }));
  return <section className="admin-shell"><div className="container">
    <div className="admin-page-head"><div><span className="eyebrow">Content</span><h1>Articles</h1>
      <p>Open an article to edit, preview and publish it (now or at a set time), or tick several to publish or unpublish together.</p></div>
      <Link className="btn primary" href="/admin/articles/new">New article</Link>
    </div>
    <CmsBulkList rows={rows} columns={["Article", "Status", "Category", "Last changed"]} actions={["publish", "unpublish", "discard"]} noun={["article", "articles"]} initial={initial}
      filters={[
        { key: "status", label: "Status", options: [{ value: "live", label: "Live" }, { value: "draft", label: "Has a draft" }, { value: "scheduled", label: "Scheduled" }, { value: "unpublished", label: "Unpublished" }, { value: "never", label: "Never published" }] },
        { key: "category", label: "Category", options: categories.map(value => ({ value, label: value })) },
      ]}
      empty={<><h2>No articles yet</h2><p>Write the first one with New article.</p></>} />
  </div></section>;
}
