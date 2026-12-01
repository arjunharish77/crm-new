import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getAdminSession } from "@/lib/admin-auth";
import { codeGuide, type GuideKind } from "@/lib/guide-cms";
import { query } from "@/lib/db";

export const metadata: Metadata = { title: "Search", robots: { index: false, follow: false, nocache: true } };
export const dynamic = "force-dynamic";

type Hit = { href: string; title: string; detail: string };

// Search everything (plan Q10): courses, universities, articles, guides and leads in one place.
export default async function SearchPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  if (!await getAdminSession()) redirect("/admin/login");
  const raw = (await searchParams).q;
  const q = (Array.isArray(raw) ? raw[0] : raw || "").trim().slice(0, 200);
  const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const groups: Array<[string, Hit[]]> = q ? [
    ["Courses", (await query<{ id: string; name: string; university: string | null; level: string }>(`select c.id, coalesce(d.proposed_content->>'name', c.name) as name, u.name as university, c.level from course c
      left join university u on u.id=c.university_id left join catalog_working_draft d on d.entity_type='course' and d.entity_id=c.id
      where c.name ilike $1 or c.id ilike $1 or c.short_name ilike $1 or u.name ilike $1 or d.proposed_content->>'name' ilike $1 order by c.name limit 30`, [like])).rows
      .map(row => ({ href: `/admin/courses/${encodeURIComponent(row.id)}`, title: row.name, detail: `${row.university || ""} · ${row.level} · ${row.id}` }))],
    ["Universities", (await query<{ id: string; name: string; city: string | null }>("select id, name, city from university where name ilike $1 or id ilike $1 or short_name ilike $1 order by name limit 10", [like])).rows
      .map(row => ({ href: `/admin/universities/${encodeURIComponent(row.id)}`, title: row.name, detail: row.city || row.id }))],
    ["Articles", (await query<{ id: string; slug: string; title: string | null; status: string }>(`select a.id, a.slug, coalesce(a.content->>'title', d.content->>'title') as title, a.status from article a
      left join article_revision d on d.article_id=a.id and d.status='DRAFT'
      where a.slug ilike $1 or a.content->>'title' ilike $1 or d.content->>'title' ilike $1 order by a.updated_at desc limit 20`, [like])).rows
      .map(row => ({ href: `/admin/articles/${row.id}`, title: row.title || row.slug, detail: `/blog/${row.slug} · ${row.status === "PUBLISHED" ? "Live" : row.status === "ARCHIVED" ? "Unpublished" : "Not live"}` }))],
    ["Guides", (await query<{ id: string; kind: GuideKind; guide_key: string }>("select id, kind, guide_key from guide order by kind, guide_key")).rows
      .map(row => { const meta = codeGuide(row.kind, row.guide_key); return { href: `/admin/guides/${row.id}`, title: `${meta?.label || row.guide_key} ${row.kind === "eligibility" ? "eligibility" : "career scope"}`, detail: `/online-degree-guides/${meta?.slug || row.guide_key}` }; })
      .filter(hit => `${hit.title} ${hit.detail}`.toLowerCase().includes(q.toLowerCase()))],
    ["Leads", (await query<{ id: string; name: string; email: string; created_at: string }>("select id, name, email, created_at from lead_capture where name ilike $1 or email ilike $1 or phone ilike $1 order by created_at desc limit 20", [like])).rows
      .map(row => ({ href: `/admin/leads/${encodeURIComponent(row.id)}`, title: row.name, detail: `${row.email} · ${new Date(row.created_at).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}` }))],
  ] : [];
  const total = groups.reduce((sum, [, hits]) => sum + hits.length, 0);
  return <section className="admin-shell"><div className="container">
    <div className="admin-page-head"><div><span className="eyebrow">CMS</span><h1>Search</h1><p>Courses, universities, articles, guides and leads.</p></div></div>
    <form action="/admin/search" method="get" role="search" className="card cms-list-filters">
      <div className="field cms-list-search"><label htmlFor="search-page-q">Search for</label><input id="search-page-q" name="q" type="search" defaultValue={q} maxLength={200} autoFocus={!q} /></div>
      <button className="btn primary" type="submit">Search</button>
    </form>
    {q ? <p role="status">{total ? `${total} result${total === 1 ? "" : "s"} for “${q}”` : `Nothing found for “${q}”. Try part of a name, an email or a course ID.`}</p> : null}
    {groups.filter(([, hits]) => hits.length).map(([label, hits]) => <section key={label} className="card admin-detail-card cms-search-group" aria-labelledby={`search-${label}`}>
      <h2 id={`search-${label}`}>{label} <span className="admin-muted">({hits.length})</span></h2>
      <ul>{hits.map(hit => <li key={hit.href}><Link href={hit.href}>{hit.title}</Link><span className="admin-muted">{hit.detail}</span></li>)}</ul>
    </section>)}
  </div></section>;
}
