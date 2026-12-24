"use client";

import { useEffect, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from "recharts";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { DatasetTable, datasetUrl, formatDatasetCell, type DatasetResultView } from "@/components/communications/campaigns/analytics-dataset";
import { apiProblem, formatNumber } from "@/components/communications/campaigns/types";

// CA-19 / RE-04 (Piece 3 UI audit, 21 Dec 2026): four headline numbers and one trend above the
// campaign analytics tables. The numbers come from the "comm_campaign_overview" dataset (rates are
// worked out from the summed counts on the server, never averaged); the trend from "comm_campaign_daily"
// (one bar per send day, emails delivered). Caveats stay visible: opens are estimates, conversions are
// attributed, not caused. The chart has a hover tooltip and a table view.
//
// Bar colour: one validated pair (dataviz validator, 21 Dec 2026: light #1f6fb2 on #FFFFFF, dark
// #4d9ad6 on #161B26 and #0C111D, all checks pass). The accent-theme tokens (--chart-1 = --primary,
// --chart-3) failed the lightness/chroma checks in some themes, so the chart doesn't follow the accent.

type Row = Record<string, unknown>;

function useDataset(key: string, params: Record<string, string | null | undefined>) {
  const [state, setState] = useState<{ result: DatasetResultView | null; error: string | null; loading: boolean }>({ result: null, error: null, loading: true });
  const paramKey = JSON.stringify(params);
  useEffect(() => {
    let live = true;
    setState((value) => ({ ...value, loading: true, error: null }));
    apiFetch<DatasetResultView>(datasetUrl(key, JSON.parse(paramKey)))
      .then((result) => { if (live) setState({ result, error: null, loading: false }); })
      .catch((error) => { if (live) setState({ result: null, error: apiProblem(error, "This couldn't be loaded.").message, loading: false }); });
    return () => { live = false; };
  }, [key, paramKey]);
  return state;
}

/** The four tiles from the overview row. Pure, for tests. */
export function overviewTiles(row: Row | null | undefined): Array<{ key: string; label: string; value: string; caption: string }> {
  const num = (value: unknown) => (value === null || value === undefined || value === "" ? null : Number(value));
  const delivered = num(row?.delivered);
  const accepted = num(row?.accepted);
  return [
    { key: "delivered", label: "Delivered", value: formatDatasetCell(delivered, "count"), caption: accepted === null ? "No emails accepted by the provider yet" : `of ${formatNumber(accepted)} accepted by the provider` },
    { key: "open", label: "Open rate", value: formatDatasetCell(row?.openRateEstimate, "rate"), caption: "Estimate: privacy features open some emails automatically" },
    { key: "click", label: "Click rate", value: formatDatasetCell(row?.clickRate, "rate"), caption: "Of delivered emails with click tracking" },
    { key: "conversions", label: "Conversions", value: formatDatasetCell(row?.attributedConversions, "count"), caption: "Attributed, not caused: credited to the last email click" },
  ];
}

function TrendTooltip({ active, payload }: TooltipContentProps<number, string>) {
  if (!active || !payload?.length) return null;
  const row = payload[0].payload as Row;
  return (
    <div className="rounded-lg border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
      <p className="mb-1 font-medium">{formatWorkspaceDate(String(row.day))}</p>
      <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-0.5 tabular-nums">
        <dt className="text-muted-foreground">Delivered</dt><dd className="text-right">{formatDatasetCell(row.delivered, "count")}</dd>
        <dt className="text-muted-foreground">Opened (estimate)</dt><dd className="text-right">{formatDatasetCell(row.opensUnique, "count")}</dd>
        <dt className="text-muted-foreground">Clicked</dt><dd className="text-right">{formatDatasetCell(row.clicksUnique, "count")}</dd>
        <dt className="text-muted-foreground">Bounced</dt><dd className="text-right">{formatDatasetCell(row.bounced, "count")}</dd>
      </dl>
    </div>
  );
}

export function CampaignOverview({ params, title = "At a glance" }: { params: Record<string, string | null | undefined>; title?: string }) {
  const overview = useDataset("comm_campaign_overview", params);
  const daily = useDataset("comm_campaign_daily", params);
  const [asTable, setAsTable] = useState(false);
  const tiles = overviewTiles(overview.result?.rows?.[0] as Row | undefined);
  const days = useMemo(() => (daily.result?.rows ?? []) as Row[], [daily.result]);
  const totalDelivered = days.reduce((sum, row) => sum + (Number(row.delivered) || 0), 0);
  const chartLabel = days.length
    ? `Emails delivered per day, ${formatWorkspaceDate(String(days[0].day))} to ${formatWorkspaceDate(String(days[days.length - 1].day))}: ${formatNumber(totalDelivered)} in all, highest ${formatNumber(Math.max(...days.map((row) => Number(row.delivered) || 0)))} in a day.`
    : "No emails sent in this period.";

  return (
    // Where there is room (about 900 px) the four numbers sit beside the trend, two by two, instead of
    // above it (owner, 24 Dec 2026: use the width). Sized by the box it is in, not by the screen.
    <section className="@container space-y-2" aria-label={title} data-campaign-overview>
      <h3 className="text-sm font-semibold">{title}</h3>
      <div className="grid gap-3 @4xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        {overview.error ? <p role="alert" className="text-sm text-destructive">{overview.error}</p> : (
          <dl className="grid gap-3 @md:grid-cols-2 @2xl:grid-cols-4 @4xl:grid-cols-2" aria-busy={overview.loading}>
            {tiles.map((tile) => (
              <div key={tile.key} className="rounded-xl border bg-card px-4 py-2.5">
                <dt className="text-xs font-medium text-muted-foreground">{tile.label}</dt>
                <dd className="text-lg font-semibold leading-7 tabular-nums">{overview.loading ? "…" : tile.value}</dd>
                <dd className="text-xs text-muted-foreground">{tile.caption}</dd>
              </div>
            ))}
          </dl>
        )}
        <div className="min-w-0 rounded-xl border bg-card px-4 py-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium">Emails delivered per day</p>
            {days.length ? <Button type="button" size="xs" variant="ghost" aria-pressed={asTable} onClick={() => setAsTable((value) => !value)}>{asTable ? "Show the chart" : "Show as a table"}</Button> : null}
          </div>
          {daily.error ? <p role="alert" className="text-sm text-destructive">{daily.error}</p>
            : daily.loading ? <p role="status" className="text-sm text-muted-foreground">Loading…</p>
              : !days.length ? <p className="text-sm text-muted-foreground">No emails sent in this period.</p>
                : asTable && daily.result ? <DatasetTable result={daily.result} caption="Emails per day" />
                  : (
                    <div role="img" aria-label={chartLabel} className="h-40 w-full text-[#1f6fb2] dark:text-[#4d9ad6]">
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={days} margin={{ top: 4, right: 4, bottom: 0, left: 0 }} barCategoryGap={2}>
                          <CartesianGrid vertical={false} stroke="var(--border)" />
                          <XAxis dataKey="day" tickLine={false} axisLine={false} fontSize={11} stroke="var(--muted-foreground)" minTickGap={24}
                            tickFormatter={(value: string) => formatWorkspaceDate(value).replace(/,?\s*\d{4}$/, "")} />
                          <YAxis tickLine={false} axisLine={false} fontSize={11} stroke="var(--muted-foreground)" width={44} allowDecimals={false}
                            tickFormatter={(value: number) => new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 }).format(value)} />
                          <Tooltip content={(props) => <TrendTooltip {...(props as TooltipContentProps<number, string>)} />} cursor={{ fill: "var(--muted)", opacity: 0.5 }} />
                          <Bar dataKey="delivered" name="Delivered" fill="currentColor" radius={[4, 4, 0, 0]} maxBarSize={28} isAnimationActive={false} />
                        </BarChart>
                      </ResponsiveContainer>
                    </div>
                  )}
          <p className="mt-2 text-xs text-muted-foreground">Each email counts on the day it was sent, in the workspace time zone.</p>
        </div>
      </div>
    </section>
  );
}
