"use client";

import { useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatNumber, formatPercent, type AbTestResultView } from "@/components/communications/campaigns/types";

// Communications P3 WP-3I (P3-Q10): A/B results per test send, with the fixed caveats always shown (the
// server sends them; the page never adds a significance claim), and the winner choice for the held
// recipients: the author picks; choosing before the results window ends needs an extra confirmation and
// is recorded as early; "send nothing more" is also a choice.

export function AbResultsTable({ test }: { test: AbTestResultView }) {
  return (
    <div className="min-w-0 overflow-x-auto rounded-xl border bg-card">
      <Table exportName="Test results">
        <caption className="sr-only">A/B results: {test.metricLabel}</caption>
        <TableHeader>
          <TableRow>
            <TableHead scope="col">Version</TableHead>
            <TableHead scope="col">Subject</TableHead>
            <TableHead scope="col" className="text-right">Delivered</TableHead>
            <TableHead scope="col" className="text-right">{test.metricLabel}</TableHead>
            <TableHead scope="col" className="text-right">Rate</TableHead>
            <TableHead scope="col" className="text-right">Difference from A</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {test.variants.map((variant) => (
            <TableRow key={variant.key} data-variant={variant.key}>
              <TableCell className="font-medium">{variant.key}</TableCell>
              <TableCell className="max-w-72 break-words">{variant.subject ?? "—"}</TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(variant.delivered)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatNumber(variant.metricCount)}</TableCell>
              <TableCell className="text-right tabular-nums">{formatPercent(variant.rate)}</TableCell>
              <TableCell className="text-right tabular-nums">{variant.differenceFromAPoints === null ? "—" : `${variant.differenceFromAPoints > 0 ? "+" : ""}${variant.differenceFromAPoints.toFixed(1)} points`}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}

export function AbCaveats({ caveats }: { caveats: string[] }) {
  return (
    <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground" aria-label="About these results" data-ab-caveats>
      {caveats.map((caveat) => <li key={caveat}>{caveat}</li>)}
    </ul>
  );
}

export function AbWinnerChooser({ test, onChoose, busy }: {
  test: AbTestResultView;
  onChoose: (choice: { action: "select"; variantKey: string; early: boolean; reason: string } | { action: "skip"; reason: string }) => void;
  busy?: boolean;
}) {
  const [choice, setChoice] = useState<string>("");
  const [reason, setReason] = useState("");
  const [earlyOk, setEarlyOk] = useState(false);
  const remainder = test.remainder;
  if (!remainder) return null;
  if (remainder.winner?.variantKey || remainder.status !== "DUE") {
    return <p className="text-sm">{remainder.winner?.variantKey ? `Version ${remainder.winner.variantKey} goes to the ${formatNumber(remainder.held)} held recipients. ${remainder.winner.label ?? ""}` : `The held recipients' send is ${remainder.status.toLowerCase()}.`}</p>;
  }
  const finished = test.runStatus === "COMPLETED" || test.runStatus === "PARTIAL";
  const early = !test.window.ended;
  const blocked = !choice || (early && choice !== "SKIP" && !earlyOk);
  const groupId = `ab-winner-${test.runId}`;
  return (
    <fieldset className="space-y-3 rounded-lg border p-3" disabled={busy || !finished}>
      <legend className="px-1 text-sm font-medium">Version for the {formatNumber(remainder.held)} held recipients</legend>
      {!finished ? <p className="text-sm text-muted-foreground">The test versions are still being sent. You can choose once they finish.</p> : null}
      {finished && early && test.window.endsAt ? <p className="text-sm text-status-warning-foreground">The results window you chose ends {formatWorkspaceDateTime(test.window.endsAt)}. Results may still change.</p> : null}
      <span id={`${groupId}-label`} className="sr-only">Choose a version</span>
      <RadioGroup aria-labelledby={`${groupId}-label`} className="gap-1 text-sm" value={choice} onValueChange={setChoice} disabled={busy || !finished}>
        {test.variants.map((variant) => (
          <div key={variant.key} className="flex items-center gap-2">
            <RadioGroupItem id={`${groupId}-${variant.key}`} value={variant.key} />
            <Label htmlFor={`${groupId}-${variant.key}`} className="min-w-0 break-words font-normal">Version {variant.key}{variant.subject ? `: ${variant.subject}` : ""}</Label>
          </div>
        ))}
        <div className="flex items-center gap-2">
          <RadioGroupItem id={`${groupId}-skip`} value="SKIP" />
          <Label htmlFor={`${groupId}-skip`} className="font-normal">Send nothing more to them</Label>
        </div>
      </RadioGroup>
      {early && choice && choice !== "SKIP" ? (
        <label className="inline-flex items-start gap-2 text-sm">
          <Checkbox checked={earlyOk} onCheckedChange={(checked) => setEarlyOk(checked === true)} />
          <span>Choose now, before the results window ends (recorded as an early choice)</span>
        </label>
      ) : null}
      <div className="space-y-1">
        <label htmlFor={`${groupId}-reason`} className="text-xs font-medium">Note (optional)</label>
        <Textarea id={`${groupId}-reason`} rows={2} maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} />
      </div>
      <Button type="button" size="sm" disabled={blocked} isLoading={busy}
        onClick={() => onChoose(choice === "SKIP" ? { action: "skip", reason } : { action: "select", variantKey: choice, early, reason })}>
        {choice === "SKIP" ? "Send nothing more" : "Use this version"}
      </Button>
    </fieldset>
  );
}

export function AbResults({ tests, canManage, onChoose, busyRunId }: {
  tests: AbTestResultView[];
  canManage: boolean;
  onChoose: (test: AbTestResultView, choice: Parameters<Parameters<typeof AbWinnerChooser>[0]["onChoose"]>[0]) => void;
  busyRunId?: string | null;
}) {
  if (!tests.length) return <p className="text-sm text-muted-foreground">No A/B results yet: they appear once a test send starts.</p>;
  return (
    <div className="space-y-4">
      {tests.map((test) => (
        <section key={test.runId} aria-label={`A/B test of the send on ${test.window.startsAt ? formatWorkspaceDateTime(test.window.startsAt) : "this campaign"}`} className="space-y-3" data-ab-test={test.runId}>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge tone="neutral">{test.testPercent >= 100 ? "Everyone split" : `${test.testPercent} % test share`}</Badge>
            <span>Compared by {test.metricLabel.toLowerCase()}, over {test.windowHours} hours</span>
            {test.window.ended ? <Badge tone="success">Window ended</Badge> : <Badge tone="info">Window open</Badge>}
          </div>
          <AbResultsTable test={test} />
          <AbCaveats caveats={test.caveats} />
          {test.ruleLabel ? <p className="text-xs text-muted-foreground">Automatic choice: {test.ruleLabel}</p> : null}
          <p className="text-xs text-muted-foreground">Counted up to {formatWorkspaceDateTime(test.countedUntil)}.</p>
          {canManage ? <AbWinnerChooser test={test} busy={busyRunId === test.runId} onChoose={(choice) => onChoose(test, choice)} /> : null}
        </section>
      ))}
    </div>
  );
}
