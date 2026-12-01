import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { CheckAllSources } from "@/components/check-all-sources";
import { FactsCsvImport } from "@/components/facts-csv-import";
import { StagePreparedUpdatesButton } from "@/components/stage-prepared-updates-button";
import { formatWhen } from "@/components/cms-ui";
import { SiteSessionForm } from "@/components/site-session-form";
import { getCurrentSession } from "@/lib/site-session";
import { getAdminSession } from "@/lib/admin-auth";
import { courseListItems } from "@/lib/cms-lists";
import { pool, query } from "@/lib/db";
import { getPreparedUpdatesPreview, PREPARED_CHECKED_AT } from "@/lib/prepared-updates-batch";

export const metadata: Metadata = { title: "Fees & eligibility", robots: { index: false, follow: false, nocache: true } };
export const dynamic = "force-dynamic";

// Fees and eligibility tools (plan Q2, Q8): the spreadsheet, checking every source, the prepared
// source-checked updates and the weekly source check.
export default async function FactsPage() {
  if (!await getAdminSession()) redirect("/admin/login");
  const client = await pool.connect();
  let prepared;
  try { prepared = await getPreparedUpdatesPreview(client); } finally { client.release(); }
  const [courses, weekly, session] = await Promise.all([
    courseListItems(),
    query<{ import_id: string; entity_key: string; source_url: string; comparison: string; created_at: string; review_status: string; name: string | null }>(`
      select si.id as import_id, sii.entity_key, sii.source_url, sii.raw_data->>'comparison' as comparison, sii.created_at, sii.review_status, c.name
      from source_import_item sii join source_import si on si.id=sii.source_import_id left join course c on c.id=sii.entity_key and sii.entity_type='course'
      where si.metadata->>'workflow'='weekly-source-check' order by sii.created_at desc limit 40`).then(result => result.rows),
    getCurrentSession(),
  ]);
  const ready = prepared.filter(item => !item.reason);
  const checkable = courses.filter(course => course.live && course.checkBlocks.length).map(course => ({ id: course.id, title: course.name, blocks: course.checkBlocks }));
  return <section className="admin-shell"><div className="container">
    <div className="admin-page-head"><div><span className="eyebrow">Catalog</span><h1>Fees &amp; eligibility</h1>
      <p>Tools for checking and updating fees and eligibility across all courses. To verify or publish particular courses, use <Link href="/admin/courses">Courses</Link> (tick the rows, then Mark verified or Publish).</p></div></div>

    <section className="card admin-detail-card" aria-labelledby="session-heading">
      <h2 id="session-heading">Admission session</h2>
      <p>The session the site names in fee guides, UGC-DEB status lines and FAQs (now <strong>{session}</strong>). Change it once you&apos;ve rechecked the fees and UGC-DEB status for the new session.</p>
      <SiteSessionForm current={session} />
    </section>

    <section className="card admin-detail-card" aria-labelledby="sheet-heading">
      <h2 id="sheet-heading">Spreadsheet</h2>
      <p>Download every course&apos;s fees (Indian, NRI, foreign, international and Nepal, Bhutan, Bangladesh, Sri Lanka) and eligibility as one sheet. Edit it in Excel or Google Sheets and upload it: you&apos;ll see every change before anything is saved, and changes are saved as drafts for you to publish. Courses with a draft are exported with the draft&apos;s values.</p>
      <p><a className="btn ghost" href="/api/admin/facts-csv" download>Download the sheet (CSV)</a></p>
      <FactsCsvImport />
    </section>

    <section className="card admin-detail-card" aria-labelledby="check-heading">
      <h2 id="check-heading">Check the official pages</h2>
      <p>Fetches each live course&apos;s official page and compares the fees, minimum marks and subjects we show. Anything that differs is marked “Changed at source” on Needs attention and the course. Amity&apos;s site sometimes refuses automatic checks; check those by hand and use Mark verified.</p>
      <CheckAllSources items={checkable} />
    </section>

    <section className="card admin-detail-card" aria-labelledby="prepared-heading">
      <h2 id="prepared-heading">Updates prepared from the {PREPARED_CHECKED_AT} recheck</h2>
      <p>Fees, fee tables, eligibility text and checker rules read from the official pages and prospectuses on {PREPARED_CHECKED_AT}. Loading puts them into each course&apos;s draft (keeping any other draft edits); nothing goes live until you publish. Fee tables whose semester payments don&apos;t add up are held for you to check on the course page.</p>
      {ready.length ? <>
        <details><summary>{ready.length} course{ready.length === 1 ? "" : "s"} with updates</summary>
          <ul className="cms-plan-list">{ready.map(item => <li key={item.courseId} data-ok="true"><strong><Link href={`/admin/courses/${encodeURIComponent(item.courseId)}`}>{item.name}</Link></strong><span>{item.changes.join("; ")}{item.held.length ? ` (held: ${item.held.join("; ")})` : ""}</span></li>)}</ul>
        </details>
        <StagePreparedUpdatesButton courseIds={ready.map(item => item.courseId)} checkedAt={PREPARED_CHECKED_AT} />
      </> : <p role="status">Every course already has these updates (live or in its draft).</p>}
      {prepared.some(item => item.held.length && item.reason) ? <details><summary>Held for a check by hand</summary><ul>{prepared.filter(item => item.held.length && item.reason).map(item => <li key={item.courseId}><Link href={`/admin/courses/${encodeURIComponent(item.courseId)}#fees`}>{item.name}</Link>: {item.held.join("; ")}</li>)}</ul></details> : null}
    </section>

    <section className="card admin-detail-card" id="weekly" aria-labelledby="weekly-heading">
      <h2 id="weekly-heading">Weekly source check</h2>
      <p>Every week the server reads the official MUJ and SMU pages behind each live course and records any page that changed. A changed page marks that course&apos;s facts “Changed at source” until you verify them again.</p>
      {weekly.length ? <div className="admin-table-region"><table className="checklist-table"><caption className="sr-only">Recent weekly check results</caption>
        <thead><tr><th scope="col">Course</th><th scope="col">Result</th><th scope="col">When</th><th scope="col"><span className="sr-only">Evidence</span></th></tr></thead>
        <tbody>{weekly.map(item => <tr key={`${item.import_id}-${item.source_url}`}>
          <th scope="row">{item.name ? <Link href={`/admin/courses/${encodeURIComponent(item.entity_key)}#fees`}>{item.name}</Link> : item.entity_key}<small>{item.source_url}</small></th>
          <td>{item.comparison === "CHANGED" ? <span className="admin-state" data-tone="error">Page changed</span> : <span className="admin-state" data-tone="neutral">First capture</span>}{item.review_status !== "NEEDS_REVIEW" ? <small>{item.review_status.toLowerCase()}</small> : null}</td>
          <td>{formatWhen(new Date(item.created_at).toISOString())}</td>
          <td><Link href={`/admin/source-imports/${item.import_id}`}>Evidence</Link></td>
        </tr>)}</tbody></table></div> : <p>No changes recorded yet. Results appear here after the weekly check runs on the server.</p>}
    </section>
  </div></section>;
}
