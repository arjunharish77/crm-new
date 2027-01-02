"use client";

import type { ReactNode } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { CheckCircle2, Circle, CircleAlert, Clock, Info } from "lucide-react";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { type ChecklistItem, type ChecklistKey, type ChecklistStatus } from "@/lib/communication-reports/setup-checklist";
import { codesText } from "@/lib/communication-copy/codes";
import type { StatusTone } from "@/lib/display/status";
import { currentEmailSettingsHref } from "@/components/communications/email-settings-links";

// Communications P2 WP-M: the "Email setup" checklist (Settings › Messaging & AI › Email, Setup tab). Read only:
// each item says what is in place or missing, who fixes it, and links to the page where the workspace
// admin fixes it. Items only Unnatify can fix say so (no link).
// UI audit 2026-12-16 (SU-01, SU-02, SU-04): no raw codes for tenants (the summary already says what is
// missing in words; Super Admins also see the stable codes as a small detail line), the route blockers
// are named by checklist item, and each fix button says what it does.

export type EmailSetupView = {
  generatedAt: string;
  items: ChecklistItem[];
  progress: { done: number; required: number };
  readyToSend: boolean;
  routingReadiness: { ready: boolean; blockers: string[]; warnings: string[] };
};

const STATUS: Record<ChecklistStatus, { label: string; tone: StatusTone; Icon: typeof CheckCircle2 }> = {
  DONE: { label: "Done", tone: "success", Icon: CheckCircle2 },
  ACTION: { label: "Needs action", tone: "warning", Icon: CircleAlert },
  WAITING: { label: "In progress", tone: "info", Icon: Clock },
  INFO: { label: "Info", tone: "neutral", Icon: Info },
  NOT_AVAILABLE: { label: "Pending", tone: "neutral", Icon: Circle },
};

/** What the fix button does, per item (SU-04). */
const FIX_LABEL: Partial<Record<ChecklistKey, string>> = {
  domain: "Add a domain",
  dmarc: "Open domains",
  sender: "Add a sender",
  replyTo: "Manage Reply-To",
  postalAddress: "Add postal address",
  credits: "View credits",
};

/** Which checklist item each routing readiness blocker belongs to (SU-02: name items, not codes). */
const BLOCKER_ITEM: Record<string, ChecklistKey> = {
  FEATURE_DISABLED_EMAIL: "features",
  FEATURE_DISABLED_WORKFLOW: "features",
  DOMAIN_UNVERIFIED: "domain",
  CONFIGURATION_SET_NOT_READY: "configurationSets",
  SENDER_NOT_READY: "sender",
  CREDIT_ACCOUNT_MISSING: "credits",
  PRICE_NOT_CONFIGURED: "credits",
  NO_CREDITS_AVAILABLE: "credits",
};

/** The route blockers as checklist item labels, de-duplicated; unknown codes in words. */
export function routeBlockerLabels(blockers: readonly string[], items: readonly ChecklistItem[]): string[] {
  const out: string[] = [];
  for (const code of blockers) {
    const key = BLOCKER_ITEM[code];
    const label = (key && items.find((item) => item.key === key)?.label) || codesText([code])[0];
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

export function ChecklistRow({ item, showCodes = false }: { item: ChecklistItem; showCodes?: boolean }) {
  const status = STATUS[item.status];
  const Icon = status.Icon;
  return (
    <li className="flex min-w-0 gap-3 border-b py-2.5 last:border-b-0" data-item={item.key} data-status={item.status}>
      <Icon className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm font-medium">{item.label}</span>
          <StatusBadge tone={status.tone} label={status.label} />
          {!item.required ? <span className="text-xs text-muted-foreground">Optional</span> : null}
        </div>
        <p className="text-sm text-muted-foreground">{item.summary}</p>
        {item.status !== "DONE" && item.fixedBy === "BOTH" ? (
          <p className="text-xs text-muted-foreground">Unnatify also has a part in this one.</p>
        ) : null}
        {showCodes && item.missing.length && item.status !== "DONE" ? (
          <p className="break-all text-xs text-muted-foreground" data-missing-codes>Codes (Super Admin): {item.missing.join(", ")}</p>
        ) : null}
      </div>
      {item.href && item.status !== "DONE" && (item.fixedBy === "CLIENT_ADMIN" || item.fixedBy === "BOTH") ? (
        <Button asChild variant="outline" size="sm" className="shrink-0 self-start">
          <HoverLink href={currentEmailSettingsHref(item.href)}>{FIX_LABEL[item.key] ?? "Open"}</HoverLink>
        </Button>
      ) : null}
    </li>
  );
}

/** Who has the next move (S2): the workspace admin, Unnatify, or nobody. */
export function checklistGroups(items: readonly ChecklistItem[]) {
  const open = items.filter((item) => item.status !== "DONE" && item.status !== "INFO");
  const yours = open.filter((item) => item.fixedBy === "CLIENT_ADMIN" || item.fixedBy === "BOTH");
  const ours = open.filter((item) => !yours.includes(item));
  return { yours, ours, rest: items.filter((item) => !open.includes(item)) };
}

function ChecklistGroup({ title, note, items, showCodes }: { title: string; note?: string; items: readonly ChecklistItem[]; showCodes: boolean }) {
  return (
    <section aria-label={title}>
      <h2 className="text-sm font-semibold">{title}</h2>
      {note ? <p className="text-sm text-muted-foreground">{note}</p> : null}
      {items.length ? <ul aria-label={title}>{items.map((item) => <ChecklistRow key={item.key} item={item} showCodes={showCodes} />)}</ul> : null}
    </section>
  );
}

/** `action` sits at the right of the status line (the Setup tab's "Check again"). */
export function EmailSetupChecklist({ view, showCodes = false, action }: { view: EmailSetupView; showCodes?: boolean; action?: ReactNode }) {
  const routeBlockers = routeBlockerLabels(view.routingReadiness.blockers, view.items);
  const { yours, ours, rest } = checklistGroups(view.items);
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex min-h-8 flex-wrap items-center gap-3">
        <StatusBadge tone={view.readyToSend ? "success" : "warning"} label={view.readyToSend ? "Ready to send" : "Not ready yet"} />
        <span className="text-sm text-muted-foreground">{view.progress.done} of {view.progress.required} required items done</span>
        {action ? <span className="ml-auto">{action}</span> : null}
      </div>
      {yours.length || ours.length ? (
        <>
          <ChecklistGroup title="For you to do" note={yours.length ? undefined : "Nothing right now. We'll finish our part."} items={yours} showCodes={showCodes} />
          {ours.length ? <ChecklistGroup title="Unnatify is doing" note="You don't need to do anything for these. Contact support if one takes long." items={ours} showCodes={showCodes} /> : null}
        </>
      ) : null}
      {rest.length ? <ChecklistGroup title={yours.length || ours.length ? "Done and optional" : "Everything is in place"} items={rest} showCodes={showCodes} /> : null}
      {routeBlockers.length ? (
        <p className="text-xs text-muted-foreground" data-route-blockers>Unnatify will switch your email on once these are done: {routeBlockers.join(", ")}.</p>
      ) : null}
    </div>
  );
}
