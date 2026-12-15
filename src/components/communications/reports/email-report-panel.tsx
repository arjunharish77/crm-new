"use client";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { EMAIL_REPORT_DATASETS, isEmailReportKey, type EmailMessageDimension } from "@/lib/communication-reports/datasets";

// Communications P2 WP-M: the email report controls inside the Reports library viewer
// (inbuilt-reports-section.tsx): the "group by" choice, and what the result was read from (freshness,
// period, time zone, metric version, notes, balance summary and how each number is counted).

const DIMENSION_LABELS: Record<EmailMessageDimension, string> = {
  status: "Status",
  category: "Category",
  sender: "Sender",
  domain: "Sending domain",
  day: "Day",
  route: "Route",
  entryPoint: "Entry point",
  reason: "Reason",
};

/** Query parameters for an email report (empty for any other report). */
export function emailReportParams(reportKey: string, groupBy: string | null): Record<string, string> {
  if (!isEmailReportKey(reportKey)) return {};
  const dataset = EMAIL_REPORT_DATASETS[reportKey];
  if (!dataset.dimensions.length) return {};
  const value = groupBy && (dataset.dimensions as readonly string[]).includes(groupBy) ? groupBy : dataset.defaultGroupBy;
  return value ? { groupBy: value } : {};
}

export function EmailReportGroupBySelect({ reportKey, value, onChange }: { reportKey: string; value: string | null; onChange: (value: string) => void }) {
  if (!isEmailReportKey(reportKey)) return null;
  const dataset = EMAIL_REPORT_DATASETS[reportKey];
  if (!dataset.dimensions.length) return null;
  const current = value && (dataset.dimensions as readonly string[]).includes(value) ? value : dataset.defaultGroupBy ?? dataset.dimensions[0];
  return (
    <Select value={current} onValueChange={onChange}>
      <SelectTrigger className="h-8 w-[200px]" aria-label="Group by">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {dataset.dimensions.map((dimension) => (
          <SelectItem key={dimension} value={dimension}>By {DIMENSION_LABELS[dimension].toLowerCase()}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

type EmailReportMetaInput = {
  reportKey?: string;
  generatedAt?: string;
  timeZone?: string;
  metricVersion?: string;
  window?: { from: string; to: string };
  freshness?: { latestMessageChangeAt: string | null; latestProviderEventAt: string | null };
  notes?: string[];
  summary?: Array<{ label: string; value: string | number | null }>;
  definitions?: Record<string, string>;
};

export function EmailReportMeta({ report }: { report: EmailReportMetaInput | null }) {
  if (!report || !isEmailReportKey(report.reportKey)) return null;
  const at = (value: string | null | undefined) => (value ? formatWorkspaceDateTime(value) : "none yet");
  return (
    <div className="space-y-2 border-b px-4 py-3 text-xs text-muted-foreground">
      <p>
        {report.window ? `${report.window.from} to ${report.window.to}` : null}
        {report.timeZone ? ` (${report.timeZone})` : null}
        {" · "}Read live at {at(report.generatedAt)}
        {report.freshness ? ` · latest change ${at(report.freshness.latestMessageChangeAt)}` : null}
        {report.freshness && report.reportKey === "email_delivery" ? ` · latest provider event ${at(report.freshness.latestProviderEventAt)}` : null}
        {report.metricVersion ? ` · ${report.metricVersion}` : null}
      </p>
      <p>Empty means no data. N/A means the number isn&apos;t available for those emails.</p>
      {report.notes?.length ? <ul className="list-disc space-y-0.5 pl-4">{report.notes.map((note) => <li key={note}>{note}</li>)}</ul> : null}
      {report.summary?.length ? (
        <dl className="grid gap-x-6 gap-y-1 text-sm text-foreground sm:grid-cols-2">
          {report.summary.map((item) => (
            <div key={item.label} className="flex justify-between gap-3 border-b py-1 last:border-b-0">
              <dt className="text-muted-foreground">{item.label}</dt>
              <dd className="text-right">{item.value === null || item.value === undefined ? "—" : typeof item.value === "number" ? item.value.toLocaleString("en-IN") : item.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {report.definitions ? (
        <details>
          <summary className="cursor-pointer">How these numbers are counted</summary>
          <dl className="mt-1 space-y-0.5">
            {Object.entries(report.definitions).map(([key, text]) => (
              <div key={key}><dt className="inline font-medium text-foreground">{key}: </dt><dd className="inline">{text}</dd></div>
            ))}
          </dl>
        </details>
      ) : null}
    </div>
  );
}
