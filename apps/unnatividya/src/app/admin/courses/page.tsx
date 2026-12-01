import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { CmsBulkList, type ListRow } from "@/components/cms-bulk-list";
import { CmsDraftPill, CmsLivePill, CmsStatePill } from "@/components/cms-ui";
import { getAdminSession } from "@/lib/admin-auth";
import { FACT_BLOCK_LABEL } from "@/lib/cms-facts";
import { courseListItems } from "@/lib/cms-lists";

export const metadata: Metadata = { title: "Courses", robots: { index: false, follow: false, nocache: true } };
export const dynamic = "force-dynamic";

type Search = Record<string, string | string[] | undefined>;

// Courses (plan Q10): one list replacing Courses, Catalog preview, Content quality, Catalog
// revisions and the Publishing checklist, with filters and bulk actions.
export default async function CoursesPage({ searchParams }: { searchParams: Promise<Search> }) {
  if (!await getAdminSession()) redirect("/admin/login");
  const params = await searchParams;
  const initial = Object.fromEntries(Object.entries(params).map(([key, value]) => [key, (Array.isArray(value) ? value[0] : value) || ""]));
  const courses = await courseListItems();
  const universities = [...new Map(courses.map(course => [course.universityId, course.universityName])).entries()];
  const rows: ListRow[] = courses.map(course => ({
    kind: "course", id: course.id, title: course.name, href: `/admin/courses/${encodeURIComponent(course.id)}`, subtitle: `${course.universityName} · ${course.level} · ${course.id}`,
    searchText: `${course.name} ${course.id} ${course.universityName} ${course.stream}`,
    filters: {
      university: [course.universityId], level: [course.level],
      status: [course.live ? "live" : course.unpublished ? "unpublished" : "never", ...(course.draft ? ["draft"] : [])],
      facts: [...new Set(course.facts.map(fact => fact.state)), ...(course.facts.every(fact => fact.state === "verified" || !fact.hasFacts) ? ["all-verified"] : [])],
    },
    checkBlocks: course.checkBlocks,
    cells: [
      <span key="s" className="cms-pills"><CmsLivePill live={course.live} /><CmsDraftPill draft={Boolean(course.draft)} /></span>,
      course.fee ? `₹${course.fee.toLocaleString("en-IN")}` : "Not set",
      <ul key="f" className="cms-fact-pills" aria-label="Facts">{course.facts.filter(fact => fact.hasFacts).map(fact => <li key={fact.block} title={fact.reason}>{FACT_BLOCK_LABEL[fact.block]} <CmsStatePill state={fact.state} /></li>)}</ul>,
    ],
  }));
  return <section className="admin-shell"><div className="container">
    <div className="admin-page-head"><div><span className="eyebrow">Catalog</span><h1>Courses</h1>
      <p>Open a course to edit, verify and publish it, or tick several to publish, verify or unpublish them together. Drafts stay private until you publish.</p></div>
      <div className="course-actions"><Link className="btn ghost" href="/admin/facts">Fees &amp; eligibility tools</Link><Link className="btn primary" href="/admin/courses/new">New course</Link></div>
    </div>
    <CmsBulkList rows={rows} columns={["Course", "Status", "Indian fee", "Facts"]} actions={["publish", "verify", "check", "unpublish", "discard"]} noun={["course", "courses"]} initial={initial}
      filters={[
        { key: "status", label: "Status", options: [{ value: "live", label: "Live" }, { value: "draft", label: "Has a draft" }, { value: "unpublished", label: "Unpublished" }, { value: "never", label: "Never published" }] },
        { key: "facts", label: "Facts", options: [{ value: "changed-at-source", label: "Changed at source" }, { value: "needs-check", label: "Needs check" }, { value: "all-verified", label: "All verified" }] },
        { key: "university", label: "University", options: universities.map(([value, label]) => ({ value, label })) },
        { key: "level", label: "Level", options: [{ value: "UG", label: "Undergraduate" }, { value: "PG", label: "Postgraduate" }] },
      ]}
      empty={<><h2>No courses yet</h2><p>Create the first course with New course.</p></>} />
  </div></section>;
}
