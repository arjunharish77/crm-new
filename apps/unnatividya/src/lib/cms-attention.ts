import { cache } from "react";
import { getCrmSyncConfig } from "@/lib/crm-sync";
import { courseListItems, universityListItems } from "@/lib/cms-lists";
import { loadLiveCatalogSnapshot } from "@/lib/catalog-snapshot-server";
import { pool } from "@/lib/db";

// "Needs attention" (plan B5): what the one admin should look at next. Each item links to a
// filtered list where it can be fixed, singly or in bulk.
export type AttentionItem = { key: string; count: number; title: string; detail: string; href: string; tone: "error" | "warning" | "info" };

export const loadAttention = cache(async () => {
  const [courses, universities, content, leads, crm, catalog] = await Promise.all([
    courseListItems(),
    universityListItems(),
    pool.query<{ article_drafts: number; guide_drafts: number; scheduled: number; schedule_failed: number }>(`select
      (select count(*)::int from article_revision where status='DRAFT') as article_drafts,
      (select count(*)::int from guide_revision where status='DRAFT') as guide_drafts,
      (select count(*)::int from article_revision where status='NEEDS_REVIEW' and scheduled_for is not null) as scheduled,
      (select count(*)::int from article_revision where status='DRAFT' and schedule_error is not null) as schedule_failed`).then(result => result.rows[0]),
    pool.query<{ waiting: number; failed: number }>(`select count(*) filter (where crm_sync_status in ('PENDING','QUEUED'))::int as waiting,
      count(*) filter (where crm_sync_status = 'FAILED')::int as failed from lead_capture`).then(result => result.rows[0]),
    getCrmSyncConfig().catch(() => null),
    loadLiveCatalogSnapshot().catch(() => ({ snapshot: null, issues: [{ entityType: "catalog" as const, entityId: "catalog", field: "database", message: "The catalog couldn't be read." }] })),
  ]);
  const live = courses.filter(course => course.live);
  const changed = live.filter(course => course.facts.some(fact => fact.state === "changed-at-source"));
  const needsCheck = live.filter(course => course.facts.some(fact => fact.hasFacts && fact.state === "needs-check"));
  const neverVerified = live.filter(course => course.facts.some(fact => fact.hasFacts && fact.state === "needs-check" && /never verified/i.test(fact.reason)));
  const catalogDrafts = courses.filter(course => course.draft).length + universities.filter(university => university.draft).length;
  const items: AttentionItem[] = [];
  if (catalog.issues.length) items.push({ key: "catalog", count: catalog.issues.length, tone: "error", title: "Published catalog problems", detail: catalog.issues.slice(0, 3).map(issue => `${issue.entityId}: ${issue.message}`).join(" · "), href: "/admin/courses" });
  if (changed.length) items.push({ key: "changed", count: changed.length, tone: "error", title: "Changed at source", detail: "The official page changed or differs from what we show. Compare and update.", href: "/admin/courses?facts=changed-at-source" });
  if (needsCheck.length) items.push({ key: "check", count: needsCheck.length, tone: "warning", title: "Facts need a check", detail: `Not verified in the last 90 days, changed since, or never verified${neverVerified.length ? ` (${neverVerified.length} never verified)` : ""}.`, href: "/admin/courses?facts=needs-check" });
  if (catalogDrafts) items.push({ key: "catalog-drafts", count: catalogDrafts, tone: "info", title: "Course and university drafts", detail: "Saved but not published yet.", href: "/admin/courses?status=draft" });
  if (content.article_drafts) items.push({ key: "article-drafts", count: content.article_drafts, tone: "info", title: "Article drafts", detail: content.schedule_failed ? `${content.schedule_failed} could not publish at their scheduled time.` : "Saved but not published yet.", href: "/admin/articles?status=draft" });
  if (content.guide_drafts) items.push({ key: "guide-drafts", count: content.guide_drafts, tone: "info", title: "Guide drafts", detail: "Saved but not published yet.", href: "/admin/guides?status=draft" });
  if (crm?.isEnabled && (leads.waiting || leads.failed)) items.push({ key: "crm", count: leads.waiting + leads.failed, tone: leads.failed ? "error" : "warning", title: "Leads not in the CRM", detail: `${leads.failed} failed, ${leads.waiting} waiting to be sent.`, href: "/admin/crm-sync" });
  return { items, scheduled: content.scheduled, courses, total: items.filter(item => item.tone !== "info").reduce((sum, item) => sum + item.count, 0) };
});
