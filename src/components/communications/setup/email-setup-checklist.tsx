"use client";

import Link from "next/link";
import { CheckCircle2, Circle, CircleAlert, Clock, Info } from "lucide-react";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { CHECKLIST_FIXER_LABEL, type ChecklistItem, type ChecklistKey, type ChecklistStatus } from "@/lib/communication-reports/setup-checklist";
import { codesText } from "@/lib/communication-copy/codes";
import type { StatusTone } from "@/lib/display/status";

// Communications P2 WP-M: the "Email setup" checklist (Settings › Messaging › Email setup). Read only:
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
    <li className="flex min-w-0 gap-3 border-b py-4 last:border-b-0" data-item={item.key} data-status={item.status}>
      <Icon className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="font-medium">{item.label}</span>
          <StatusBadge tone={status.tone} label={status.label} />
          {!item.required ? <span className="text-xs text-muted-foreground">Optional</span> : null}
        </div>
        <p className="text-sm text-muted-foreground">{item.summary}</p>
        {item.status !== "DONE" && item.fixedBy !== "NONE" ? (
          <p className="text-xs text-muted-foreground">Who fixes it: <span className="font-medium text-foreground">{CHECKLIST_FIXER_LABEL[item.fixedBy]}</span></p>
        ) : null}
        {showCodes && item.missing.length && item.status !== "DONE" ? (
          <p className="break-all text-xs text-muted-foreground" data-missing-codes>Codes (Super Admin): {item.missing.join(", ")}</p>
        ) : null}
      </div>
      {item.href && item.status !== "DONE" && (item.fixedBy === "CLIENT_ADMIN" || item.fixedBy === "BOTH") ? (
        <Button asChild variant="outline" size="sm" className="shrink-0 self-start">
          <Link href={item.href}>{FIX_LABEL[item.key] ?? "Open"}</Link>
        </Button>
      ) : null}
    </li>
  );
}

export function EmailSetupChecklist({ view, showCodes = false }: { view: EmailSetupView; showCodes?: boolean }) {
  const routeBlockers = routeBlockerLabels(view.routingReadiness.blockers, view.items);
  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <StatusBadge tone={view.readyToSend ? "success" : "warning"} label={view.readyToSend ? "Ready to send" : "Not ready yet"} />
        <span className="text-sm text-muted-foreground">{view.progress.done} of {view.progress.required} required items done</span>
      </div>
      <ul aria-label="Email setup checklist">
        {view.items.map((item) => <ChecklistRow key={item.key} item={item} showCodes={showCodes} />)}
      </ul>
      {routeBlockers.length ? (
        <p className="text-xs text-muted-foreground" data-route-blockers>Unnatify will switch your email on once these are done: {routeBlockers.join(", ")}.</p>
      ) : null}
    </div>
  );
}
