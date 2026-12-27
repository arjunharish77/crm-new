import { appBaseUrlString } from "@/lib/app-url";

const PAGES = {
  lead: (id: string) => `leads/${id}`,
  opportunity: (id: string) => `opportunities/${id}`,
  task: (id: string) => `tasks?taskId=${id}`,
  case: (id: string) => `cases/${id}`,
  application: (id: string) => `applications/${id}`,
} as const;
export type LinkedRecord = keyof typeof PAGES;

/** The record's page in the CRM. Opening it still needs the person's own sign-in. */
export function recordLink(type: LinkedRecord, id: string) {
  return `${appBaseUrlString()}/dashboard/${PAGES[type](encodeURIComponent(id))}`;
}

/** An activity has no page of its own: it is on its lead's or opportunity's, whichever this account can open. */
export function activityLink(row: { leadId?: string | null; leadClosed?: boolean; opportunityId?: string | null; opportunityClosed?: boolean }) {
  if (row.leadId && !row.leadClosed) return recordLink("lead", row.leadId);
  return row.opportunityId && !row.opportunityClosed ? recordLink("opportunity", row.opportunityId) : null;
}
