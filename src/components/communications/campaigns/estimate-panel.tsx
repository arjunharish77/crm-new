"use client";

import { useState } from "react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { ESTIMATE_PROBLEM_TEXT, EXCLUSION_REASON_TEXT, apiProblem, formatNumber, type CampaignEstimateView } from "@/components/communications/campaigns/types";

// Communications P3 WP-3G (built with WP-3O): the dry run and cost estimate of the saved draft, from
// GET /api/communications/campaigns/:id/estimate. Read-only: nothing is reserved, frozen or sent.

function money(minor: string, currency: string) {
  try {
    const format = new Intl.NumberFormat("en-IN", { style: "currency", currency });
    const digits = format.resolvedOptions().maximumFractionDigits ?? 2;
    return format.format(Number(BigInt(minor)) / 10 ** digits);
  } catch {
    return `${minor} (minor units, ${currency})`;
  }
}

export function EstimateSummary({ estimate }: { estimate: CampaignEstimateView }) {
  const reasons = Object.entries(estimate.eligibility.byReason).filter(([, count]) => (count ?? 0) > 0);
  return (
    <div className="space-y-3 text-sm" data-campaign-estimate>
      <dl className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <div><dt className="text-xs text-muted-foreground">Records in the audience</dt><dd className="font-semibold tabular-nums">{formatNumber(estimate.records)}</dd></div>
        <div>
          <dt className="text-xs text-muted-foreground">{estimate.eligibility.exact ? "Can be emailed" : "Can be emailed (estimate)"}</dt>
          <dd className="font-semibold tabular-nums">{formatNumber(estimate.eligibleEstimate)}</dd>
        </div>
        <div><dt className="text-xs text-muted-foreground">Would be sent (after the budget)</dt><dd className="font-semibold tabular-nums">{formatNumber(estimate.recipientsToSend)}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Credits (1 per recipient accepted)</dt><dd className="font-semibold tabular-nums">up to {formatNumber(estimate.credits.estimated)}</dd></div>
        {estimate.ab ? (
          <div className="sm:col-span-2 lg:col-span-4">
            <dt className="text-xs text-muted-foreground">A/B test</dt>
            <dd>
              {estimate.ab.testPercent >= 100
                ? `Everyone split between ${estimate.ab.variants} versions: about ${formatNumber(estimate.ab.perVariant)} each.`
                : `Test send: about ${formatNumber(estimate.ab.testRecipients)} (${estimate.ab.testPercent} %), about ${formatNumber(estimate.ab.perVariant)} per version; ${formatNumber(estimate.ab.held)} held for the chosen version.`}
            </dd>
          </div>
        ) : null}
        {estimate.amount ? (
          <div><dt className="text-xs text-muted-foreground">Value at the current price</dt><dd className="font-semibold tabular-nums">{money(estimate.amount.minor, estimate.amount.currency)}</dd></div>
        ) : null}
        {estimate.balance.availableNow !== null ? (
          <div><dt className="text-xs text-muted-foreground">Credits available now</dt><dd className="font-semibold tabular-nums">{formatNumber(estimate.balance.availableNow)}</dd></div>
        ) : null}
        {estimate.balance.sufficient !== null ? (
          <div><dt className="text-xs text-muted-foreground">Enough credits</dt><dd className="font-semibold">{estimate.balance.sufficient ? "Yes" : "No"}</dd></div>
        ) : null}
      </dl>
      {reasons.length ? (
        <div>
          <p className="text-xs font-medium text-muted-foreground">{estimate.eligibility.exact ? "Left out" : `Left out among the first ${formatNumber(estimate.eligibility.sampledRecords)} checked`}</p>
          <ul className="mt-1 space-y-0.5">
            {reasons.map(([reason, count]) => <li key={reason} className="flex justify-between gap-3"><span>{EXCLUSION_REASON_TEXT[reason] ?? reason}</span><span className="tabular-nums">{formatNumber(count ?? 0)}</span></li>)}
          </ul>
        </div>
      ) : null}
      {estimate.problems.length ? (
        <ul className="space-y-1" aria-label="Problems">
          {estimate.problems.map((problem) => <li key={problem} className="rounded-md border border-status-warning bg-status-warning/40 px-2 py-1 text-status-warning-foreground">{ESTIMATE_PROBLEM_TEXT[problem] ?? problem}</li>)}
        </ul>
      ) : null}
      <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
        {estimate.notes.map((note) => <li key={note}>{note}</li>)}
      </ul>
      <p className="text-xs text-muted-foreground">Estimated {formatWorkspaceDateTime(estimate.generatedAt)}.</p>
    </div>
  );
}

/**
 * CA-14 (21 Dec 2026): "Check recipients and cost" saves the draft first when it has unsaved changes
 * (or was never saved) through `ensureSaved`, then estimates the saved version. `onEstimated` tells
 * the composer's checklist the cost was checked.
 */
export function EstimatePanel({ campaignId, dirty, ensureSaved, onEstimated, disabled = false }: {
  campaignId: string | null;
  dirty: boolean;
  /** Saves the draft and returns its id (null when the save failed or was refused). */
  ensureSaved?: () => Promise<string | null>;
  onEstimated?: (estimate: CampaignEstimateView) => void;
  disabled?: boolean;
}) {
  const [estimate, setEstimate] = useState<CampaignEstimateView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const id = (dirty || !campaignId) && ensureSaved ? await ensureSaved() : campaignId;
      if (!id) return;
      const result = await apiFetch<CampaignEstimateView>(`/communications/campaigns/${encodeURIComponent(id)}/estimate`);
      setEstimate(result);
      onEstimated?.(result);
    } catch (caught) {
      const problem = apiProblem(caught, "The estimate couldn't be made.");
      setError(problem.errors.length ? problem.errors.map((item) => item.message).join(" ") : problem.message);
    } finally {
      setBusy(false);
    }
  };
  const canRun = !!campaignId || !!ensureSaved;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={run} disabled={!canRun || disabled} isLoading={busy}>Check recipients and cost</Button>
        <span className="text-xs text-muted-foreground">
          {!canRun ? "Save the draft first." : dirty || !campaignId ? "Saves the draft first, then counts eligible recipients and estimates credits. Nothing is sent." : "Counts eligible recipients and estimates credits. Nothing is sent."}
        </span>
      </div>
      {/* The region is always there for screen readers; it takes no room until it has something. */}
      <div aria-live="polite" className="[&:not(:empty)]:mt-3">
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        {estimate ? <EstimateSummary estimate={estimate} /> : null}
      </div>
    </div>
  );
}
