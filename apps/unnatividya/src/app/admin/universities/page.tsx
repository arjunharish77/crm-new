import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { CmsBulkList, type ListRow } from "@/components/cms-bulk-list";
import { CmsDraftPill, CmsLivePill } from "@/components/cms-ui";
import { getAdminSession } from "@/lib/admin-auth";
import { universityListItems } from "@/lib/cms-lists";

export const metadata: Metadata = { title: "Universities", robots: { index: false, follow: false, nocache: true } };
export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;

export default async function UniversitiesPage({ searchParams }: { searchParams: Promise<Search> }) {
  if (!await getAdminSession()) redirect("/admin/login");
  const params = await searchParams;
  const initial = Object.fromEntries(Object.entries(params).map(([key, value]) => [key, (Array.isArray(value) ? value[0] : value) || ""]));
  const universities = await universityListItems();
  const rows: ListRow[] = universities.map(university => ({
    kind: "university", id: university.id, title: university.name, href: `/admin/universities/${encodeURIComponent(university.id)}`, subtitle: `${university.city} · ${university.id}`,
    searchText: `${university.name} ${university.id} ${university.city}`,
    filters: { status: [university.live ? "live" : university.unpublished ? "unpublished" : "never", ...(university.draft ? ["draft"] : [])] },
    cells: [<span key="s" className="cms-pills"><CmsLivePill live={university.live} /><CmsDraftPill draft={Boolean(university.draft)} /></span>, <Link key="c" href={`/admin/courses?university=${encodeURIComponent(university.id)}`}>{university.courses} courses</Link>],
  }));
  return <section className="admin-shell"><div className="container">
    <div className="admin-page-head"><div><span className="eyebrow">Catalog</span><h1>Universities</h1>
      <p>Open a university to edit and publish it. A university can&apos;t be unpublished while its courses are live.</p></div>
      <Link className="btn primary" href="/admin/universities/new">New university</Link>
    </div>
    <CmsBulkList rows={rows} columns={["University", "Status", "Courses"]} actions={["publish", "unpublish", "discard"]} noun={["university", "universities"]} initial={initial}
      filters={[{ key: "status", label: "Status", options: [{ value: "live", label: "Live" }, { value: "draft", label: "Has a draft" }, { value: "unpublished", label: "Unpublished" }, { value: "never", label: "Never published" }] }]}
      empty={<><h2>No universities yet</h2><p>Create one with New university.</p></>} />
  </div></section>;
}
