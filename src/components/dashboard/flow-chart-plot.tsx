"use client";

import { ResponsiveContainer, Sankey, Tooltip } from "recharts";
import { formatReportValue } from "@/lib/report-format";

// The flow chart of a dashboard widget, apart because it brings recharts: widget-library.tsx fetches it when one is drawn.

// A node of the flow chart with its name and total beside it.
function SankeyNode(props: any) {
    const { x = 0, y = 0, width = 0, height = 0, payload } = props;
    return (
        <g>
            <rect x={x} y={y} width={width} height={height} rx={2} fill="var(--primary)" />
            <text x={x + width + 6} y={y + height / 2} dy={4} fontSize={12} fill="var(--foreground)">{`${payload?.name ?? ''} (${formatReportValue(payload?.value ?? 0, 'count')})`}</text>
        </g>
    );
}

export function FlowChartPlot({ data }: { data: any }) {
    return (
        <ResponsiveContainer width="100%" height="100%">
            <Sankey
                data={data}
                nodePadding={20}
                margin={{ top: 8, right: 120, bottom: 8, left: 0 }}
                node={<SankeyNode />}
                link={{ stroke: 'var(--primary)', strokeOpacity: 0.25 }}
            >
                <Tooltip />
            </Sankey>
        </ResponsiveContainer>
    );
}
