'use client';

import { useVisibleInterval } from "@/hooks/use-visible-interval";
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ChartNoAxesColumn, MoreVertical, RefreshCw, Table2 } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardAction } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import Link from 'next/link';
import { apiFetch } from '@/lib/api';
import { registerSessionCache, sessionCacheScope } from '@/lib/session-cache-registry';
import { ACTION_LABELS } from '@/components/next-best-action/nba-panel';
import { useModuleEnabled } from '@/components/auth/feature-gate';
import { formatWorkspaceDate, formatWorkspaceDateInput, formatWorkspaceRelativeTime } from '@/lib/date-format';
import { cn } from '@/lib/utils';
import { ResponsiveContainer, Sankey, Tooltip } from 'recharts';
import { DrillLink, useDrilldown } from '@/components/reports/drilldown';
import { ReportChart } from '@/components/reports/report-chart';
import { ReportTable } from '@/components/reports/report-table';
import { TableDownload } from '@/components/ui/table';
import { downloadCsv } from '@/lib/table-download';
import { formatReportValue, plainLabel } from '@/lib/report-format';
import type { ReportTable as TableData } from '@/lib/report-presentation';
import { useAuth } from '@/providers/auth-provider';
import { isChartWidget, isLeadStatusWidget, minWidgetHeight, pivotLabel, presentReportPart, presentWidget, trendRange, unfilteredNote, widgetFigure, widgetFilterSupport, widgetLimitNote, type LeadStatusName } from '@/lib/report-widget';
import { requestQueue } from '@/lib/request-queue';
import type { GridMove } from '@/lib/dashboard-layout';
import { useLeadStatuses } from '@/hooks/use-lead-statuses';

// A chart or list with nothing in it: one plain line in the middle of the card.
function WidgetEmpty({ children = 'Nothing to show yet.' }: { children?: string }) {
    return <p role="status" className="flex h-full min-h-20 items-center justify-center text-center text-sm text-muted-foreground">{children}</p>;
}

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

function HeatmapGrid({ rows }: { rows: Array<{ row: string; col: string; value: number }> }) {
    const rowLabels = [...new Set(rows.map((cell) => cell.row))];
    const colLabels = [...new Set(rows.map((cell) => cell.col))];
    const maxValue = Math.max(1, ...rows.map((cell) => Number(cell.value ?? 0)));
    const valueByKey = new Map(rows.map((cell) => [`${cell.row}\u0000${cell.col}`, Number(cell.value ?? 0)]));

    if (!rows.length) return <WidgetEmpty />;

    return (
        <><div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs">
                <thead>
                    <tr>
                        <th className="p-1 text-left font-medium text-muted-foreground">Group</th>
                        {colLabels.map((col) => (
                            <th key={col} className="p-1 text-center font-medium text-muted-foreground">{formatReportValue(col)}</th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {rowLabels.map((row) => (
                        <tr key={row}>
                            <th scope="row" className="p-1 text-left font-medium text-muted-foreground">{formatReportValue(row)}</th>
                            {colLabels.map((col) => {
                                const value = valueByKey.get(`${row}\u0000${col}`) ?? 0;
                                const intensity = value / maxValue;
                                return (
                                    <td key={col} className="p-1 text-center">
                                        <div
                                            className="rounded"
                                            style={{ backgroundColor: `color-mix(in srgb, var(--primary) ${Math.round(intensity * 45)}%, transparent)`, padding: '6px 4px' }}
                                        >
                                            {formatReportValue(value, 'percent')}
                                        </div>
                                    </td>
                                );
                            })}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
        <TableDownload onDownload={() => downloadCsv("heatmap", [["Group", ...colLabels.map((col) => formatReportValue(col))], ...rowLabels.map((row) => [formatReportValue(row), ...colLabels.map((col) => valueByKey.get(`${row}\u0000${col}`) ?? 0)])])} /></>
    );
}

// Gap checklist Module 17's chart-library expansion, "pivot table" sub-item.
function PivotTableWidget({ rowLabels, columnLabels, cells, rowField, columnField, leadStatus }: { rowLabels: string[]; columnLabels: string[]; cells: Record<string, Record<string, number>>; rowField?: string | null; columnField?: string | null; leadStatus: LeadStatusName }) {
    if (!rowLabels.length || !columnLabels.length) return <WidgetEmpty />;
    return (
        <><div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs">
                <thead>
                    <tr className="border-b">
                        <th className="p-1.5 text-left font-medium text-muted-foreground">Group</th>
                        {columnLabels.map((column) => (
                            <th key={column} className="p-1.5 text-right font-medium text-muted-foreground">{pivotLabel(column, columnField, leadStatus)}</th>
                        ))}
                    </tr>
                </thead>
                <tbody>
                    {rowLabels.map((row) => (
                        <tr key={row} className="border-b last:border-0">
                            <th scope="row" className="p-1.5 text-left font-medium">{pivotLabel(row, rowField, leadStatus)}</th>
                            {columnLabels.map((column) => (
                                <td key={column} className="p-1.5 text-right tabular-nums">{formatReportValue(cells[row]?.[column] ?? 0, 'decimal')}</td>
                            ))}
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
        <TableDownload onDownload={() => downloadCsv("pivot", [["Group", ...columnLabels.map((column) => pivotLabel(column, columnField, leadStatus))], ...rowLabels.map((row) => [pivotLabel(row, rowField, leadStatus), ...columnLabels.map((column) => cells[row]?.[column] ?? 0)])])} /></>
    );
}

// Gap checklist Module 17, item 4 (advanced dashboard builder: cross-filtering/drill-down).
// Deliberately scoped to LEADS/OPPORTUNITIES module-backed widgets only -- see the matching
// comment on getDashboardWidgetDataForTenant (crm.ts) for why report-backed and ACTIVITIES
// widgets don't participate.

// Every TREND widget on a dashboard used to fetch the annotations separately; they now share
// one request, reused for a minute -- and only within the same workspace and person.
let sharedAnnotations: { scope: string; at: number; promise: Promise<any[]> } | null = null;
registerSessionCache(() => { sharedAnnotations = null; });
function loadSharedAnnotations(): Promise<any[]> {
    const scope = sessionCacheScope();
    if (!sharedAnnotations || sharedAnnotations.scope !== scope || Date.now() - sharedAnnotations.at > 60_000) {
        sharedAnnotations = {
            scope,
            at: Date.now(),
            promise: apiFetch<any[]>('/reports/annotations').then((result) => (Array.isArray(result) ? result : [])).catch(() => {
                sharedAnnotations = null;
                return [];
            }),
        };
    }
    return sharedAnnotations.promise;
}

// A dashboard with many widgets asks for a few at a time, so opening one doesn't hold up the rest of
// the workspace.
const loadWidget = requestQueue(4);

export type DashboardCrossFilter = { module: 'LEADS' | 'OPPORTUNITIES'; field: string; value: string; label: string } | null;

interface WidgetProps {
    widget: {
        id: string;
        title: string;
        type: string;
        config: any;
        layout: any;
        isOwner?: boolean;
    };
    onEdit?: () => void;
    onDelete?: () => void;
    /** While customizing: one step in the grid, for people who don't drag. */
    onMove?: (move: GridMove) => void;
    canMove?: (move: GridMove) => boolean;
    crossFilter?: DashboardCrossFilter;
    onCrossFilter?: (filter: DashboardCrossFilter) => void;
    /** The dashboard's own filters, as the report filter bar sends them (from, to, owner, team). */
    filters?: Record<string, string>;
}

const NO_FILTERS: Record<string, string> = {};

const WIDGET_MOVES: Array<[GridMove, string]> = [
    ["up", "Move up"], ["down", "Move down"], ["left", "Move left"], ["right", "Move right"],
    ["wider", "Wider"], ["narrower", "Narrower"], ["taller", "Taller"], ["shorter", "Shorter"],
];

// Widget kinds drawn as a chart (they fill the card), and the smallest size each kind is readable
// at, in grid rows (32px each, plus 16px gaps). Used by the dashboard grid and the phone layout.
export const isChartWidgetType = isChartWidget;
export const minWidgetRows = minWidgetHeight;

export function DashboardWidget({ widget, onEdit, onDelete, onMove, canMove, crossFilter, onCrossFilter, filters = NO_FILTERS }: WidgetProps) {
    // Same client-side hide-when-disabled convention as NextBestActionPanel -- the read path
    // isn't server-gated (only generation/execution are), so this keeps the widget consistent
    // with its per-record sibling rather than showing stale data for a since-disabled module.
    const nbaModuleEnabled = useModuleEnabled('NEXT_BEST_ACTION');
    const [data, setData] = useState<any>(null);
    const [loading, setLoading] = useState(true);
    const [refreshing, setRefreshing] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [closed, setClosed] = useState(false);
    const [lastFetchedAt, setLastFetchedAt] = useState<Date | null>(null);
    const autoRefreshMinutes = Number(widget.config?.refreshPolicy?.autoRefreshMinutes) || null;
    const widgetModule = String(widget.config?.module ?? '').toUpperCase();
    const isReportBacked = Boolean(widget.config?.reportKey);
    const { user } = useAuth();
    const drilldown = useDrilldown();
    const activeFilter = crossFilter && crossFilter.module === widgetModule ? crossFilter : null;
    const { display } = useLeadStatuses({ enabled: isLeadStatusWidget(widget) });
    const leadStatus = useCallback((value: string) => display(value).label, [display]);

    // Only what this widget follows, so changing another filter doesn't load it again.
    const support = widgetFilterSupport(widget, user);
    const query = new URLSearchParams({
        ...(support.dates ? { ...(filters.from ? { from: filters.from } : {}), ...(filters.to ? { to: filters.to } : {}) } : {}),
        ...(support.owner ? { ...(filters.owner ? { owner: filters.owner } : {}), ...(filters.team ? { team: filters.team } : {}) } : {}),
        ...(activeFilter ? { filterModule: activeFilter.module, filterField: activeFilter.field, filterValue: activeFilter.value } : {}),
    }).toString();

    const latest = useRef(0);
    const fetchData = useCallback(async (isManual = false) => {
        // An answer to an earlier question (other filters) never replaces a newer one.
        const request = ++latest.current;
        if (isManual) setRefreshing(true);
        try {
            const result = await loadWidget(() => (request === latest.current ? apiFetch(`/dashboard-widgets/${widget.id}/data${query ? `?${query}` : ''}`) : Promise.resolve(null)));
            if (request !== latest.current) return;
            setData(result);
            setError(null);
            setClosed(false);
            setLastFetchedAt(new Date());
        } catch (err: any) {
            if (request !== latest.current) return;
            // A refresh failure keeps whatever data is already on screen (a stale-but-real
            // value beats blanking the widget) -- the warning icon/message below surfaces it.
            setError(err.message || "This widget couldn't be loaded.");
            setClosed(err.status === 403);
        } finally {
            if (request === latest.current) {
                setLoading(false);
                setRefreshing(false);
            }
        }
    }, [widget.id, query]);

    // Other filters mean other figures: the old ones go, so a failure can't leave them on screen.
    useEffect(() => {
        setLoading(true);
        setData(null);
        setError(null);
        void fetchData();
        return () => { latest.current += 1; };
    }, [fetchData]);

    // Gap checklist Module 17, item 21 ("analytics annotations" -- overlay onto chart
    // rendering). Only TREND has a date-keyed x-axis (`group` is a formatted "DD/MM/YYYY"
    // string, matching formatWorkspaceDate's own output exactly) that an annotation's
    // `occurredAt` date can line up against -- BAR/PIE/etc. group by a non-date dimension, so
    // there's nothing meaningful to overlay there.
    const [annotations, setAnnotations] = useState<any[]>([]);
    useEffect(() => {
        if (widget.type !== 'TREND') return;
        let alive = true;
        loadSharedAnnotations().then((result) => { if (alive) setAnnotations(result); });
        return () => { alive = false; };
    }, [widget.type]);
    // Days come as "DD/MM/YYYY" or as a plain date; both are shown as DD/MM/YYYY.
    const chartAnnotations = widget.type === 'TREND' && Array.isArray(data)
        ? annotations.filter((annotation) => data.some((point: any) => formatReportValue(point?.group) === formatWorkspaceDate(annotation.occurredAt)))
        : [];
    const [asTable, setAsTable] = useState(false);

    // A BAR widget can originate a cross-filter (clicking a bar); toggling the same value again
    // clears it. Only module-backed LEADS/OPPORTUNITIES BAR widgets are click-targets, matching
    // the server-side scope exactly.
    const canOriginateFilter = widget.type === 'BAR' && !isReportBacked && (widgetModule === 'LEADS' || widgetModule === 'OPPORTUNITIES') && Boolean(onCrossFilter);
    const handleBarClick = (value: string) => {
        if (!canOriginateFilter || !onCrossFilter) return;
        const field = widgetModule === 'OPPORTUNITIES' ? 'stage' : String(widget.config?.groupBy ?? 'status');
        if (!value) return;
        if (activeFilter && activeFilter.field === field && activeFilter.value === value) {
            onCrossFilter(null);
        } else {
            onCrossFilter({ module: widgetModule as 'LEADS' | 'OPPORTUNITIES', field, value, label: `${widget.title}: ${widgetModule === 'LEADS' && field === 'status' && value !== 'Unknown' ? leadStatus(value) : formatReportValue(value, /^[A-Z][A-Z0-9_]+$/.test(value) ? 'code' : 'text')}` });
        }
    };

    // Gap checklist Module 10's "performance UX polish" item, "background refresh
    // indicators" -- `fetchData(true)`, not `fetchData()`, so a silent scheduled refresh
    // spins the same "Refresh now" icon a manual click already does. Paused while the tab is
    // hidden (round-2 plan P9).
    useVisibleInterval(() => fetchData(true), autoRefreshMinutes && autoRefreshMinutes >= 1 ? autoRefreshMinutes * 60_000 : null);

    if (loading) return <Skeleton className="size-full rounded-2xl" />;
    if (error && data === null) return (
        <Card className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center">
            <p className="text-sm font-medium">{widget.title}</p>
            {/* Closed to this person: nothing failed, and trying again wouldn't help. */}
            <p role={closed ? "status" : "alert"} className={cn("text-sm", closed ? "text-muted-foreground" : "text-destructive")}>{error}</p>
            {closed ? null : <Button size="sm" variant="outline" onClick={() => { setLoading(true); void fetchData(); }}><RefreshCw className="size-4" />Try again</Button>}
        </Card>
    );

    const trend = widget.type === 'TREND' && !isReportBacked && filters.from ? trendRange(filters, formatWorkspaceDateInput(new Date())).grain : 'day';
    const note = [
        unfilteredNote(widget, { dates: !!(filters.from || filters.to), people: !!(filters.owner || filters.team) }, user),
        trend === 'day' ? null : trend === 'week' ? 'One point a week' : 'One point a month',
        widgetLimitNote(widget.type, data),
    ].filter(Boolean).join(' · ');

    const freshnessIndicator = (
        <span className={cn('inline-flex items-center gap-1 text-xs', error ? 'text-destructive' : 'text-muted-foreground')}>
            {error ? <AlertTriangle className="size-3" /> : null}
            {error
                ? `Couldn't refresh. Showing figures from ${lastFetchedAt ? formatWorkspaceRelativeTime(lastFetchedAt) : 'earlier'}`
                : lastFetchedAt
                    ? `Updated ${formatWorkspaceRelativeTime(lastFetchedAt)}${note ? ` · ${note}` : ''}`
                    : null}
        </span>
    );

    const content = presentWidget(widget, data, leadStatus);
    const chartTable: TableData | null = content?.kind === 'chart' || content?.kind === 'funnel' ? {
        key: 'chart', title: widget.title,
        columns: [{ key: 'label', label: content.chart.kind === 'line' ? 'Date' : content.kind === 'funnel' ? 'Stage' : 'Group', type: 'text' }, ...content.chart.series.map((series) => ({ key: series.key, label: series.label, type: content.chart.type }))],
        rows: content.chart.rows.map((row, index) => ({ id: String(index), cells: row })),
    } : null;

    const renderContent = () => {
        if (asTable && chartTable) return <ReportTable table={chartTable} showTitle={false} download />;
        if (content?.kind === 'empty') return <WidgetEmpty>{content.text}</WidgetEmpty>;
        if (content?.kind === 'figure') {
            return (
                <div className="flex h-full flex-col justify-center">
                    <p className="text-2xl font-semibold tracking-tight">{content.value}</p>
                    <p className="mt-1 text-sm text-muted-foreground">{content.label}</p>
                </div>
            );
        }
        if (content?.kind === 'table') return <ReportTable table={content.table} showTitle={false} download />;
        if (content?.kind === 'funnel') {
            // Won and lost are outcomes, not steps, so they sit beside the funnel.
            return (
                <div className="flex h-full flex-col gap-3">
                    <div className="min-h-0 flex-1 overflow-y-auto"><ReportChart chart={content.chart} showTitle={false} /></div>
                    <dl className="flex gap-4 border-t pt-2 text-sm">
                        <div className="flex gap-1.5"><dt className="text-muted-foreground">Won</dt><dd className="font-semibold">{formatReportValue(content.won, 'count')}</dd></div>
                        <div className="flex gap-1.5"><dt className="text-muted-foreground">Lost</dt><dd className="font-semibold">{formatReportValue(content.lost, 'count')}</dd></div>
                    </dl>
                </div>
            );
        }
        if (content?.kind === 'chart') {
            const selected = activeFilter ? content.values.indexOf(activeFilter.value) : -1;
            return (
                <ReportChart
                    chart={content.chart}
                    showTitle={false}
                    fill
                    onSelect={canOriginateFilter ? (index) => handleBarClick(content.values[index]) : content.chart.links && drilldown ? (index) => { const link = content.chart.links![index]; if (link) drilldown.open(link.href, link.label); } : undefined}
                    selected={canOriginateFilter && selected >= 0 ? selected : null}
                    markers={chartAnnotations.map((annotation) => ({ id: String(annotation.id), label: formatWorkspaceDate(annotation.occurredAt), text: String(annotation.label ?? '') }))}
                />
            );
        }
        switch (widget.type) {
            case 'HEATMAP':
                return <HeatmapGrid rows={Array.isArray(data) ? data : []} />;

            case 'SANKEY': {
                const sankeyData = data && Array.isArray(data.nodes) && Array.isArray(data.links) ? data : { nodes: [], links: [] };
                if (!sankeyData.nodes.length || !sankeyData.links.length) return <WidgetEmpty />;
                return (
                    <figure aria-label={widget.title} className="h-full">
                        <ResponsiveContainer width="100%" height="100%">
                            <Sankey
                                data={sankeyData}
                                nodePadding={20}
                                margin={{ top: 8, right: 120, bottom: 8, left: 0 }}
                                node={<SankeyNode />}
                                link={{ stroke: 'var(--primary)', strokeOpacity: 0.25 }}
                            >
                                <Tooltip />
                            </Sankey>
                        </ResponsiveContainer>
                        <figcaption className="sr-only">{sankeyData.links.map((link: any) => `${sankeyData.nodes[link.source]?.name ?? 'Unknown'} to ${sankeyData.nodes[link.target]?.name ?? 'Unknown'}: ${link.value}`).join('. ')}</figcaption>
                    </figure>
                );
            }

            case 'PIVOT':
                return (
                    <PivotTableWidget
                        rowLabels={Array.isArray(data?.rowLabels) ? data.rowLabels : []}
                        columnLabels={Array.isArray(data?.columnLabels) ? data.columnLabels : []}
                        cells={data?.cells ?? {}}
                        rowField={data?.rowField}
                        columnField={widget.config?.pivot?.columnGroupBy ? `${widget.config.pivot.columnGroupBy.object}.${widget.config.pivot.columnGroupBy.field}` : null}
                        leadStatus={leadStatus}
                    />
                );

            case 'NBA': {
                if (!nbaModuleEnabled) {
                    return <WidgetEmpty>Suggested actions are switched off in this workspace.</WidgetEmpty>;
                }
                const items = Array.isArray(data) ? data : [];
                if (items.length === 0) {
                    return <WidgetEmpty>No suggested actions right now.</WidgetEmpty>;
                }
                return (
                    <div className="space-y-2">
                        {items.map((item: any) => (
                            <Link
                                key={item.id}
                                href={`/dashboard/${item.recordType === 'OPPORTUNITY' ? 'opportunities' : 'leads'}/${item.recordId}`}
                                className="block rounded-lg border p-2.5 text-sm transition-colors hover:bg-accent"
                            >
                                <div className="flex items-center justify-between gap-2">
                                    <span className="truncate font-medium">{item.recordName}</span>
                                    <span className="shrink-0 text-xs text-muted-foreground">
                                        {ACTION_LABELS[item.actionType] ?? plainLabel(String(item.actionType ?? ''))}
                                    </span>
                                </div>
                                {item.reason && (
                                    <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{item.reason}</p>
                                )}
                            </Link>
                        ))}
                    </div>
                );
            }

            default:
                return <WidgetEmpty>This kind of widget can&apos;t be shown.</WidgetEmpty>;
        }
    };

    // Dashboard sharing (gap checklist Module 17, item 3): a shared (TEAM/TENANT) widget is now
    // listed for viewers beyond its creator, but edit/delete stay creator-only server-side --
    // hide the menu entirely for a non-owner rather than showing controls that would just 403.
    const isOwner = widget.isOwner !== false;
    const renderMenu = () => isOwner ? (onEdit || onDelete || onMove ? (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" aria-label={`${widget.title || "Widget"} options`}>
                    <MoreVertical className="size-4" />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
                {onEdit ? <DropdownMenuItem onClick={onEdit}>Edit</DropdownMenuItem> : null}
                {onMove ? (
                    <>
                        <DropdownMenuSeparator />
                        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Move or resize</DropdownMenuLabel>
                        {/* The menu stays open, so a widget can go several steps at once. */}
                        {WIDGET_MOVES.map(([move, label]) => (
                            <DropdownMenuItem key={move} disabled={!canMove?.(move)} onSelect={(event) => { event.preventDefault(); onMove(move); }}>{label}</DropdownMenuItem>
                        ))}
                        <DropdownMenuSeparator />
                    </>
                ) : null}
                {onDelete ? <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={onDelete}>Delete</DropdownMenuItem> : null}
            </DropdownMenuContent>
        </DropdownMenu>
    ) : null) : (
        <span className="text-xs text-muted-foreground" title="Shared with you. Only its owner can change it.">
            Shared
        </span>
    );

    const refreshButton = (
        <Button variant="ghost" size="icon-sm" onClick={() => fetchData(true)} disabled={refreshing} title="Refresh now" aria-label={`Refresh ${widget.title}`}>
            <RefreshCw className={cn('size-4', refreshing ? 'animate-spin' : '')} />
        </Button>
    );

    const tableButton = chartTable ? (
        <Button variant="ghost" size="icon-sm" onClick={() => setAsTable((value) => !value)} aria-pressed={asTable} title={asTable ? 'Show as a chart' : 'Show as a table'} aria-label={`Show ${widget.title} as a table`}>
            {asTable ? <ChartNoAxesColumn className="size-4" /> : <Table2 className="size-4" />}
        </Button>
    ) : null;

    // A number widget: title and actions on one row, the value, then when it was updated. (The
    // actions used to float over the value's icon, and the "Updated" line over the value.)
    if (widget.type === 'STAT') {
        const saved = presentReportPart(widget, data);
        const figure = saved?.figures[0];
        const value = saved ? figure?.value ?? '—' : widgetFigure(widget.config, data);
        return (
            <Card className="flex h-full flex-col gap-2 overflow-hidden rounded-2xl py-4">
                <div className="flex items-start justify-between gap-2 px-5">
                    <span className="min-w-0 truncate pt-1.5 text-sm font-medium text-muted-foreground" title={widget.title}>{widget.title}</span>
                    <div className="-mr-2 flex shrink-0 items-center gap-0.5">
                        {refreshButton}
                        {renderMenu()}
                    </div>
                </div>
                <div className="min-h-0 flex-1 px-5 truncate text-2xl font-semibold tracking-tight" title={value}>{figure?.href ? <DrillLink href={figure.href} label={figure.hrefLabel} className="hover:underline">{value}</DrillLink> : value}</div>
                {saved && !figure && saved.notes[0] ? <p className="px-5 text-xs text-muted-foreground">{saved.notes[0]}</p> : null}
                <div className="px-5">{freshnessIndicator}</div>
            </Card>
        );
    }

    // Charts fill the card's height (the grid sets it); lists and tables scroll inside it. Charts
    // used to be a fixed 250px and spilled out of shorter cards over the widgets below.
    return (
        <Card className="flex h-full flex-col gap-3 overflow-hidden rounded-2xl py-4">
            <CardHeader className="px-5">
                <CardTitle className="truncate text-base font-bold" title={widget.title}>{widget.title}</CardTitle>
                <CardAction className="-mr-2 flex items-center gap-0.5">
                    {tableButton}
                    {refreshButton}
                    {renderMenu()}
                </CardAction>
            </CardHeader>
            <CardContent className={cn('min-h-0 flex-1 px-5', isChartWidgetType(widget.type) && !asTable ? '' : 'overflow-auto')}>
                {renderContent()}
            </CardContent>
            <div className="px-5">{freshnessIndicator}</div>
        </Card>
    );
}
