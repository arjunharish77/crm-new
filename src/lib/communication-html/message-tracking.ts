import { catalogueEntriesFromTemplate, type CatalogueEntry } from "@/lib/communication-analytics/link-catalogue";
import { applyClickTracking, type ClickTrackingHook } from "@/lib/communication-html/click-tracking";
import { applyLinkPolicy } from "@/lib/communication-html/link-policy";

// Opens and clicks on every workspace email to leads (owner decisions 22 Dec 2026): one-to-one,
// automation/workflow, bulk and API email. Campaigns keep their own path (campaign-variant catalogue
// built from the stored template). Here the email's final HTML (variables filled, footers added) is
// planned and tracked, and its link catalogue is built from that same HTML, so the redirect check
// (comm-tracking.ts recordClick, scope MESSAGE) sees exactly the links that were sent:
//   - web links go through the CRM's click redirect, only when their catalogue entry is trackable
//     (a link the redirect would refuse is never rewritten, so a recipient never gets a dead link);
//   - unsubscribe/preference, mailto:/tel: and author no-track links are left alone;
//   - the open pixel while opens are tracked (COMM_CLICK_TRACKING "on"; "clicks" tracks clicks only).
// The caller only uses this for workspace mail; platform sign-in/system mail never reaches it.

export type TrackingSwitch = { clicks: boolean; opens: boolean };

export type MessageTracking = {
  html: string;
  /** The email's link catalogue (scope MESSAGE): empty when no link was rewritten. */
  catalogue: CatalogueEntry[];
  rewritten: number;
  pixel: boolean;
};

export function trackMessageHtml(html: string, options: { purpose: string | null; hook: ClickTrackingHook | null; tracking: TrackingSwitch }): MessageTracking {
  if (!options.hook || (!options.tracking.clicks && !options.tracking.opens)) return { html, catalogue: [], rewritten: 0, pixel: false };
  const policy = { purpose: options.purpose, tracking: options.tracking, utm: null, trackAllPurposes: true } as const;
  const { html: planned, plan } = applyLinkPolicy(html, policy);
  const catalogue = catalogueEntriesFromTemplate(html, policy);
  const trackable = new Set(catalogue.filter((entry) => entry.tracked).map((entry) => entry.linkKey));
  const hook = options.hook;
  const guarded: ClickTrackingHook = {
    clickUrl: (link, destination) => (trackable.has(link.id) ? hook.clickUrl(link, destination) : null),
    openPixelUrl: () => hook.openPixelUrl?.() ?? null,
  };
  const tracked = applyClickTracking(planned, plan, guarded);
  return { html: tracked.html, catalogue: tracked.rewritten > 0 ? catalogue : [], rewritten: tracked.rewritten, pixel: tracked.pixel };
}
