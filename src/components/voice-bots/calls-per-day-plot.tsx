"use client";

import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";

// The bars of "Calls per day", apart because they bring recharts: dashboard-panel.tsx fetches them when they are drawn.
export function CallsPerDayPlot({ daily }: { daily: Array<{ day: string; placed: number; answered: number; inbound: number }> }) {
    return (
        <ResponsiveContainer width="100%" height="100%">
            <BarChart data={daily.map((row) => ({ ...row, label: row.day.slice(5), notAnswered: Math.max(0, row.placed - row.answered) }))} margin={{ top: 4, right: 4, bottom: 0, left: -24 }}>
                <CartesianGrid vertical={false} stroke="var(--border)" />
                <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={12} stroke="var(--muted-foreground)" minTickGap={16} />
                <YAxis allowDecimals={false} tickLine={false} axisLine={false} fontSize={12} stroke="var(--muted-foreground)" />
                <Tooltip cursor={{ fill: "var(--muted)" }} contentStyle={{ background: "var(--popover)", border: "1px solid var(--border)", borderRadius: 8, color: "var(--popover-foreground)", fontSize: 12 }} />
                <Bar dataKey="answered" name="Answered" stackId="out" fill="var(--chart-1)" isAnimationActive={false} />
                <Bar dataKey="notAnswered" name="Not answered" stackId="out" fill="var(--chart-8)" isAnimationActive={false} />
                <Bar dataKey="inbound" name="Incoming" fill="var(--chart-2)" radius={[3, 3, 0, 0]} isAnimationActive={false} />
            </BarChart>
        </ResponsiveContainer>
    );
}
