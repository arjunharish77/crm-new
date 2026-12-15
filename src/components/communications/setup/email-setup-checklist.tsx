"use client";

import Link from "next/link";
import { CheckCircle2, Circle, CircleAlert, Clock, Info } from "lucide-react";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { CHECKLIST_FIXER_LABEL, type ChecklistItem, type ChecklistStatus } from "@/lib/communication-reports/setup-checklist";
import type { StatusTone } from "@/lib/display/status";

// Communications P2 WP-M: the "Email setup" checklist (Settings › Messaging › Email setup). Read only:
// each item says what is in place or missing, who fixes it, and links to the page where the workspace
// admin fixes it. Items only Unnatify can fix say so (no link).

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

export function ChecklistRow({ item }: { item: ChecklistItem }) {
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
        {item.missing.length && item.status !== "DONE" ? <p className="break-words text-xs text-muted-foreground">Missing: {item.missing.join(", ")}</p> : null}
      </div>
      {item.href && item.status !== "DONE" && (item.fixedBy === "CLIENT_ADMIN" || item.fixedBy === "BOTH") ? (
        <Button asChild variant="outline" size="sm" className="shrink-0 self-start">
          <Link href={item.href}>Open</Link>
        </Button>
      ) : null}
    </li>
  );
}

export function EmailSetupChecklist({ view }: { view: EmailSetupView }) {
  const routeBlockers = view.routingReadiness.blockers;
  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <StatusBadge tone={view.readyToSend ? "success" : "warning"} label={view.readyToSend ? "Ready to send" : "Not ready yet"} />
        <span className="text-sm text-muted-foreground">{view.progress.done} of {view.progress.required} required items done</span>
      </div>
      <ul aria-label="Email setup checklist">
        {view.items.map((item) => <ChecklistRow key={item.key} item={item} />)}
      </ul>
      {routeBlockers.length ? (
        <p className="text-xs text-muted-foreground">Before Unnatify can move this workspace&apos;s email to Unnatify email it still needs: {routeBlockers.join(", ")}.</p>
      ) : null}
    </div>
  );
}
