import type { Metadata } from "next";
import Link from "next/link";
import { getAdminSession } from "@/lib/admin-auth";
import { loadAttention } from "@/lib/cms-attention";
import { FACT_BLOCK_LABEL, FACT_BLOCKS } from "@/lib/cms-facts";
import { query } from "@/lib/db";
import { redirect } from "next/navigation";

export const metadata: Metadata = { title: "Needs attention", robots: { index: false, follow: false, nocache: true } };
export const dynamic = "force-dynamic";

// The CMS home (plan Q10): what needs the admin next, each linking to a filtered list.
export default async function AdminHomePage() {
  if (!await getAdminSession()) redirect("/admin/login");
  const [{ items, scheduled, courses }, leads, recent] = await Promise.all([
    loadAttention(),
    query<{ week: number; prior: number; verified: number; total: number }>(`select
      count(*) filter (where created_at >= now() - interval '7 days')::int as week,
      count(*) filter (where created_at >= now() - interval '14 days' and created_at < now() - interval '7 days')::int as prior,
      count(*) filter (where email_otp_verified)::int as verified, count(*)::int as total from lead_capture`).then(result => result.rows[0]),
    query<{ id: string; name: string; course_id: string | null; email_otp_verified: boolean; crm_sync_status: string; created_at: string }>(
      "select id, name, course_id, email_otp_verified, crm_sync_status, created_at from lead_capture order by created_at desc, id desc limit 5").then(result => result.rows),
  ]);
  const courseName = new Map(courses.map(course => [course.id, course.name]));
  const live = courses.filter(course => course.live);
  return <section className="admin-shell cms-home"><div className="container">
    <div className="admin-page-head"><div><span className="eyebrow">CMS</span><h1>Needs attention</h1>
      <p>What to look at next. Each item opens a list where you can fix it, one at a time or in bulk.</p></div>
      <div className="course-actions"><Link className="btn ghost" href="/admin/facts">Fees &amp; eligibility tools</Link></div>
    </div>
    {items.length ? <ul className="cms-attention" aria-label="Needs attention">{items.map(item => <li key={item.key} className="card" data-tone={item.tone}>
      <Link href={item.href} className="cms-attention-link">
        <span className="cms-attention-count">{item.count}</span>
        <span className="cms-attention-text"><strong>{item.title}</strong><span>{item.detail}</span></span>
        <span className="cms-attention-go" aria-hidden="true">Open →</span>
      </Link>
    </li>)}</ul> : <section className="card admin-detail-card cms-all-clear"><h2>All clear</h2><p>Every live course&apos;s facts are verified within the last 90 days, nothing is waiting to publish and leads are reaching the CRM.</p></section>}

    <div className="cms-home-grid">
      <section className="card admin-detail-card" aria-labelledby="facts-heading">
        <h2 id="facts-heading">Facts on live courses</h2>
        <div className="admin-table-region"><table className="admin-mini-table"><caption className="sr-only">Verified facts per block</caption>
          <thead><tr><th scope="col">Block</th><th scope="col">Verified</th><th scope="col">Needs check</th><th scope="col">Changed at source</th></tr></thead>
          <tbody>{FACT_BLOCKS.map(block => {
            const facts = live.map(course => course.facts.find(fact => fact.block === block)!).filter(fact => fact?.hasFacts);
            const count = (state: string) => facts.filter(fact => fact.state === state).length;
            return <tr key={block}><th scope="row">{FACT_BLOCK_LABEL[block]}</th><td>{count("verified")} of {facts.length}</td>
              <td>{count("needs-check") ? <Link href="/admin/courses?facts=needs-check">{count("needs-check")}</Link> : 0}</td>
              <td>{count("changed-at-source") ? <Link href="/admin/courses?facts=changed-at-source">{count("changed-at-source")}</Link> : 0}</td></tr>;
          })}</tbody>
        </table></div>
        <p className="admin-muted">A fact is verified for 90 days, or until it changes. The weekly source check flags official pages that changed.</p>
      </section>
      <section className="card admin-detail-card" aria-labelledby="leads-heading">
        <h2 id="leads-heading">Leads</h2>
        <dl className="cms-stats">
          <div><dt>Last 7 days</dt><dd>{leads.week}</dd><dd className="admin-muted">{leads.prior} the week before</dd></div>
          <div><dt>Email verified (all time)</dt><dd>{leads.verified}</dd><dd className="admin-muted">of {leads.total}</dd></div>
        </dl>
        {recent.length ? <ul className="cms-recent-leads" aria-label="Recent leads">{recent.map(lead => <li key={lead.id}>
          <Link href={`/admin/leads/${encodeURIComponent(lead.id)}`}>{lead.name}</Link>
          <span className="admin-muted">{lead.course_id ? courseName.get(lead.course_id) || lead.course_id : "Not selected yet"} · {lead.email_otp_verified ? "email verified" : "email not verified"} · CRM {lead.crm_sync_status.toLowerCase()} · {new Date(lead.created_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })}</span>
        </li>)}</ul> : <p className="admin-muted">No enquiries yet.</p>}
        <p><Link href="/admin/leads">Open leads</Link>{scheduled ? <> · <Link href="/admin/articles?status=scheduled">{scheduled} article{scheduled === 1 ? "" : "s"} scheduled</Link></> : null}</p>
      </section>
    </div>
  </div></section>;
}
