"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, Send, XCircle } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useConfirm } from "@/components/common/dialogs-provider";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/providers/auth-provider";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { approvalOptions, changeTemplateApproval, type ApprovalAction } from "@/components/communications/templates/builder/approval";
import { approvalStatusOf, blockerSummary } from "@/components/communications/templates/builder/issue-copy";
import type { TemplateVersionView } from "@/components/communications/templates/builder/types";

// UI audit TB-17: the version's approval status and the submit / approve / reject actions, in the
// builder. Same API, transitions and self-approval rule as Settings › Integrations › "Email, SMS &
// WhatsApp" (template-approval-card.tsx); see approval.ts.

const CONFIRM: Record<ApprovalAction, (label: string) => { title: string; description: string; confirmLabel: string; destructive?: boolean }> = {
  submit: (label) => ({
    title: `Submit ${label} for approval?`,
    description: "This version can't be edited after you submit it. Saving changes later creates a new version, which needs approval again.",
    confirmLabel: "Submit for approval",
  }),
  approve: (label) => ({
    title: `Approve ${label}?`,
    description: "Campaigns can then use this version. Editing the template later creates a new version that needs approval again.",
    confirmLabel: "Approve",
  }),
  reject: (label) => ({
    title: `Reject ${label}?`,
    description: "It can't be sent any more. To use it, someone corrects the template and saves it (that makes a new version), then submits that one.",
    confirmLabel: "Reject",
    destructive: true,
  }),
};

const DONE: Record<ApprovalAction, string> = { submit: "Submitted for approval", approve: "Template approved", reject: "Template rejected" };

export function ApprovalBar({ version, dirty, onChanged }: { version: TemplateVersionView | null; dirty: boolean; onChanged: (version: TemplateVersionView) => void }) {
  const confirm = useConfirm();
  const { user } = useAuth();
  const [requireApproval, setRequireApproval] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<ApprovalAction | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiFetch<{ requireTemplateApproval?: boolean }>("/communications/settings")
      .then((settings) => { if (!cancelled) setRequireApproval(settings?.requireTemplateApproval === true); })
      .catch(() => { if (!cancelled) setRequireApproval(null); });
    return () => { cancelled = true; };
  }, []);

  const status = version ? approvalStatusOf(version.approvalStatus) : null;
  const { actions, note } = approvalOptions({ version, dirty, userId: user?.id, requireApproval });
  const blockers = version ? blockerSummary(version.sendBlockers, version.approvalStatus) : "";

  const run = async (action: ApprovalAction) => {
    if (!version) return;
    if (!(await confirm(CONFIRM[action](`version ${version.version}`)))) return;
    setBusy(action);
    try {
      const next = await changeTemplateApproval(version.id, action);
      onChanged(next);
      toast.success(DONE[action]);
    } catch (error) {
      toast.error((error as Error)?.message || "The approval status couldn't be changed");
    } finally {
      setBusy(null);
    }
  };

  let explanation: string;
  if (!version) explanation = "Campaigns can use a template only after a version of it is approved.";
  else if (version.approvalStatus === "APPROVED") explanation = `Campaigns can use this version.${version.approvedAt ? ` Approved ${formatWorkspaceDateTime(version.approvedAt)}.` : ""}`;
  else if (version.approvalStatus === "PENDING_APPROVAL") explanation = "Waiting for an admin to approve it. Campaigns can use only approved versions.";
  else if (version.approvalStatus === "REJECTED") explanation = "Campaigns can't use this version.";
  else explanation = dirty ? "Campaigns can use only approved versions." : "Next: submit this version for approval so campaigns can use it.";

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border bg-card px-3 py-2" data-testid="template-approval-bar" aria-label="Approval">
      <div className="flex min-w-0 flex-1 basis-64 flex-wrap items-center gap-2">
        {status ? <StatusBadge tone={status.tone} label={status.label} /> : <StatusBadge tone="neutral" label="Not saved yet" />}
        <p className="min-w-0 text-sm">{explanation}</p>
        {note ? <p className="w-full text-xs text-muted-foreground">{note}</p> : null}
        {blockers ? <p className="w-full text-xs text-muted-foreground">Before it can send: {blockers}</p> : null}
      </div>
      {actions.length ? (
        <div className="flex flex-wrap items-center gap-1">
          {actions.includes("submit") ? (
            <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={() => run("submit")}><Send /> {busy === "submit" ? "Submitting…" : "Submit for approval"}</Button>
          ) : null}
          {actions.includes("approve") ? (
            <Button type="button" size="sm" variant="outline" disabled={!!busy} onClick={() => run("approve")}><CheckCircle2 /> {busy === "approve" ? "Approving…" : "Approve"}</Button>
          ) : null}
          {actions.includes("reject") ? (
            <Button type="button" size="sm" variant="ghost" disabled={!!busy} onClick={() => run("reject")}><XCircle /> {busy === "reject" ? "Rejecting…" : "Reject"}</Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
