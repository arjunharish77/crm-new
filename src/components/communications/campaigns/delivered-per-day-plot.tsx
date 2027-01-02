"use client";

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis, type TooltipContentProps } from "recharts";
import { formatWorkspaceDate } from "@/lib/date-format";
import { formatDatasetCell } from "@/components/communications/campaigns/analytics-dataset";

// The bars of "Emails delivered per day", apart because they bring recharts: campaign-overview.tsx fetches them when
// they are drawn.
type Row = Record<string, unknown>;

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

export function DeliveredPerDayPlot({ days }: { days: Row[] }) {
  return (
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
  );
}
