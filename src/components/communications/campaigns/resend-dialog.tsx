"use client";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { formatWorkspaceDateTime, formatWorkspaceDateTimeInput, workspaceDateTimeInputToIso } from "@/lib/date-format";
import { SELECT_CLASS } from "@/components/communications/campaigns/audience-picker";
import { RESEND_PROBLEM_TEXT, apiProblem, formatNumber, type ResendPreviewView, type RunView } from "@/components/communications/campaigns/types";

// Communications P3 WP-3I (P3-Q11): resend a finished send to apparent non-openers or non-clickers.
// The dialog shows the server's caveat ("opens are unreliable: some people who read it will get it
// again"), what blocks it, the earliest time (24 hours after the latest send of the family) and the
// estimated recipients; the person must tick the acknowledgement before it can be scheduled. Do not
// Email and suppression are checked again when it sends; it shares the original send's budget.

export function ResendSummary({ preview }: { preview: ResendPreviewView }) {
  return (
    <div className="space-y-2 text-sm" data-resend-preview>
      <p className="rounded-md border border-status-warning bg-status-warning/40 px-2 py-1.5 text-status-warning-foreground" data-resend-caveat>{preview.caveat}</p>
      <dl className="grid gap-1 sm:grid-cols-2">
        <div><dt className="text-xs text-muted-foreground">About this many recipients</dt><dd className="font-medium tabular-nums">{formatNumber(preview.estimatedRecipients)}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Earliest send</dt><dd className="font-medium">{formatWorkspaceDateTime(preview.earliestAt)}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Budget left for this send</dt><dd className="font-medium tabular-nums">{preview.budgetRemaining === null ? "No budget cap" : `${formatNumber(preview.budgetRemaining)} credits`}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Earlier resends</dt><dd className="font-medium tabular-nums">{formatNumber(preview.previousResends)}</dd></div>
      </dl>
      {preview.resendInProgress ? <p className="text-status-warning-foreground">A resend of this send is already waiting or sending.</p> : null}
      {preview.problems.length ? (
        <ul className="list-disc space-y-0.5 pl-5 text-destructive" aria-label="What blocks a resend">
          {preview.problems.map((problem) => <li key={problem}>{RESEND_PROBLEM_TEXT[problem] ?? problem}</li>)}
        </ul>
      ) : null}
    </div>
  );
}

export function ResendDialog({ campaignId, run, onClose, onDone }: { campaignId: string; run: RunView | null; onClose: () => void; onDone: () => void }) {
  const [basis, setBasis] = useState<"NOT_OPENED" | "NOT_CLICKED">("NOT_OPENED");
  const [preview, setPreview] = useState<ResendPreviewView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [sendAt, setSendAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!run) return;
    let active = true;
    setPreview(null);
    setLoadError(null);
    setAcknowledged(false);
    apiFetch<ResendPreviewView>(`/communications/campaigns/${encodeURIComponent(campaignId)}/runs/${encodeURIComponent(run.id)}/resends?basis=${basis}`)
      .then((data) => { if (active) { setPreview(data); setSendAt(formatWorkspaceDateTimeInput(data.earliestAt)); } })
      .catch((caught) => { if (active) setLoadError(apiProblem(caught, "The resend couldn't be prepared.").message); });
    return () => { active = false; };
  }, [campaignId, run, basis]);

  const blocked = !preview || !acknowledged || preview.problems.length > 0 || preview.resendInProgress;
  const submit = async () => {
    if (!run || blocked) return;
    setBusy(true);
    setError(null);
    try {
      const iso = sendAt ? workspaceDateTimeInputToIso(sendAt) : null;
      await apiFetch(`/communications/campaigns/${encodeURIComponent(campaignId)}/runs/${encodeURIComponent(run.id)}/resends`, {
        method: "POST", body: JSON.stringify({ basis, acknowledgeCaveat: true, ...(iso ? { sendAt: iso } : {}) }),
      });
      toast.success("Resend scheduled");
      onDone();
    } catch (caught) {
      const problem = apiProblem(caught, "The resend couldn't be scheduled.");
      setError(problem.earliestAt ? `${problem.message} Earliest: ${formatWorkspaceDateTime(problem.earliestAt)}.` : problem.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <StandardDialog open={!!run} onClose={onClose} title="Resend to people who didn't open" subtitle="A new send of the approved email to part of the same audience." maxWidth="sm"
      actions={<>
        <Button variant="outline" onClick={onClose}>Cancel</Button>
        <Button onClick={submit} disabled={blocked} isLoading={busy}>Schedule the resend</Button>
      </>}>
      <div className="space-y-3">
        <div className="space-y-1.5">
          <label htmlFor="resend-basis" className="text-xs font-medium">Send to people who</label>
          <select id="resend-basis" className={SELECT_CLASS} value={basis} onChange={(event) => setBasis(event.target.value === "NOT_CLICKED" ? "NOT_CLICKED" : "NOT_OPENED")}>
            <option value="NOT_OPENED">didn&apos;t open it (opens are estimates)</option>
            <option value="NOT_CLICKED">didn&apos;t click a link</option>
          </select>
        </div>
        <div aria-live="polite">
          {loadError ? <p role="alert" className="text-sm text-destructive">{loadError}</p> : null}
          {!preview && !loadError ? <p role="status" className="text-sm text-muted-foreground">Checking…</p> : null}
          {preview ? <ResendSummary preview={preview} /> : null}
        </div>
        {preview ? (
          <>
            <div className="space-y-1.5">
              <label htmlFor="resend-at" className="text-xs font-medium">Send at (workspace time; at the earliest the time above)</label>
              <Input id="resend-at" type="datetime-local" value={sendAt} onChange={(event) => setSendAt(event.target.value)} />
            </div>
            <label className="inline-flex items-start gap-2 text-sm">
              <Checkbox checked={acknowledged} onCheckedChange={(checked) => setAcknowledged(checked === true)} aria-describedby="resend-ack-help" />
              <span>I understand that some people who read the email will get it again.</span>
            </label>
            <p id="resend-ack-help" className="text-xs text-muted-foreground">Required before scheduling. People marked Do not Email or suppressed since the first send are left out.</p>
          </>
        ) : null}
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      </div>
    </StandardDialog>
  );
}
