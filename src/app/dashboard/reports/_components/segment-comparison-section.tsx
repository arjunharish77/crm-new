"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { apiFetch } from "@/lib/api";
import { statusLabel } from "@/lib/display/status";
import { isWorkspaceAdmin } from "@/lib/navigation-access";
import { canSeeReport } from "@/lib/report-access";
import type { ReportTable as TableData } from "@/lib/report-presentation";
import { withSavedValue, type ReportLists, type ValueOption } from "@/lib/report-value-options";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ReportTable } from "@/components/reports/report-table";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { useAuth } from "@/providers/auth-provider";
import { personName } from "@/lib/person-name";

// The server compares by name (inbuilt-reports.ts resolveLeadDimensionMap), and these are its names
// for records that have no value.
const DIMENSIONS: Record<Level, ValueOption[]> = {
    LEAD: [{ value: "SOURCE", label: "Source" }, { value: "CAMPAIGN", label: "Campaign" }, { value: "OWNER", label: "Owner" }, { value: "SCORE_BAND", label: "Score band" }],
    OPPORTUNITY: [{ value: "SOURCE", label: "Lead source" }, { value: "OWNER", label: "Owner" }, { value: "OPPORTUNITY_TYPE", label: "Opportunity type" }, { value: "STAGE", label: "Stage" }, { value: "PARTNER", label: "Partner" }],
};
type Level = "LEAD" | "OPPORTUNITY";
export type ComparisonGroup = { level: Level; dimension: string; value: string };
export type ComparisonLists = Pick<ReportLists, "users" | "opportunityTypes"> & {
    segments?: Array<{ source?: string | null; campaign?: string | null }>;
    partners?: Array<{ legalBusinessName?: string | null; name?: string | null; email?: string | null; user?: { name?: string | null; email?: string | null } | null }>;
};

const START: ComparisonGroup = { level: "LEAD", dimension: "SOURCE", value: "" };
const unique = (values: Array<string | null | undefined>, empty?: ValueOption): ValueOption[] => {
    const names = [...new Set(values.map((value) => value?.trim()).filter((value): value is string => !!value && value !== empty?.value))].sort((a, b) => a.localeCompare(b));
    return [...names.map((name) => ({ value: name, label: name })), ...(empty && names.length ? [empty] : [])];
};

export function comparisonOptions(dimension: string, lists: ComparisonLists): ValueOption[] {
    switch (dimension) {
        case "SOURCE": return unique((lists.segments ?? []).map((row) => row.source), { value: "Unknown", label: "No source" });
        case "CAMPAIGN": return unique((lists.segments ?? []).map((row) => row.campaign), { value: "Unknown", label: "No campaign" });
        case "OWNER": return unique((lists.users ?? []).map((user) => personName(user, null)), { value: "Unassigned", label: "No owner" });
        case "OPPORTUNITY_TYPE": return unique((lists.opportunityTypes ?? []).map((type) => type.name));
        case "STAGE": return unique((lists.opportunityTypes ?? []).flatMap((type) => (type.stages ?? []).map((stage) => stage.name)));
        case "PARTNER": return unique((lists.partners ?? []).map((partner) => partner.legalBusinessName || partner.name || partner.user?.name || partner.email || partner.user?.email), { value: "No Partner", label: "No partner" });
        case "SCORE_BAND": return [...["HOT", "WARM", "COLD", "RISK"].map((value) => ({ value, label: statusLabel("scoreBand", value) })), { value: "Unscored", label: "No score" }];
        default: return [];
    }
}

type Segment = ComparisonGroup & { recordCount: number; wonCount: number; wonRate: number | null; avgDealValue: number | null };

export function comparisonTable(segments: Segment[], lists: ComparisonLists): TableData {
    const name = (segment: Segment) => {
        const dimension = DIMENSIONS[segment.level]?.find((item) => item.value === segment.dimension)?.label ?? "Group";
        const value = comparisonOptions(segment.dimension, lists).find((option) => option.value === segment.value)?.label ?? segment.value;
        return `${segment.level === "LEAD" ? "Leads" : "Opportunities"}, ${dimension.toLowerCase()}: ${value}`;
    };
    return {
        key: "comparison", title: "Comparison",
        columns: [
            { key: "group", label: "Group", type: "text" }, { key: "recordCount", label: "Records", type: "count" }, { key: "wonCount", label: "Won", type: "count" },
            { key: "wonRate", label: "Won share", type: "rate" }, { key: "avgDealValue", label: "Average won deal", type: "money" },
        ],
        rows: segments.map((segment, index) => ({ id: String(index), cells: { ...segment, group: name(segment) } })),
    };
}

function GroupPicker({ title, group, lists, scoring, partners, onChange }: { title: string; group: ComparisonGroup; lists: ComparisonLists; scoring: boolean; partners: boolean; onChange: (next: ComparisonGroup) => void }) {
    const id = useId();
    const options = comparisonOptions(group.dimension, lists);
    return (
        <fieldset className="min-w-0 rounded-xl border bg-card p-4">
            <legend className="px-1 text-sm font-semibold">{title}</legend>
            <div className="grid gap-3">
                <SelectField id={`${id}-level`} label="Records" value={group.level} onValueChange={(level) => onChange({ level: level as Level, dimension: "SOURCE", value: "" })}>
                    <SelectItem value="LEAD">Leads</SelectItem>
                    <SelectItem value="OPPORTUNITY">Opportunities</SelectItem>
                </SelectField>
                <SelectField id={`${id}-dimension`} label="Chosen by" value={group.dimension} onValueChange={(dimension) => onChange({ ...group, dimension, value: "" })}>
                    {DIMENSIONS[group.level].filter((item) => (scoring || item.value !== "SCORE_BAND") && (partners || item.value !== "PARTNER")).map((item) => <SelectItem key={item.value} value={item.value}>{item.label}</SelectItem>)}
                </SelectField>
                {options.length ? (
                    <SelectField id={`${id}-value`} label="Which one" value={group.value} placeholder="Choose one" onValueChange={(value) => onChange({ ...group, value })}>
                        {withSavedValue(options, group.value).map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
                    </SelectField>
                ) : (
                    <div className="space-y-1.5">
                        <Label htmlFor={`${id}-value`}>Which one</Label>
                        <Input id={`${id}-value`} value={group.value} onChange={(event) => onChange({ ...group, value: event.target.value })} aria-describedby={`${id}-help`} />
                        <p id={`${id}-help`} className="text-xs text-muted-foreground">Type its full name.</p>
                    </div>
                )}
            </div>
        </fieldset>
    );
}

// Reports › Compare two groups (R21): both groups are chosen from lists, then
// press Compare.
export function SegmentComparisonSection() {
    const { user } = useAuth();
    const scoring = useModuleEnabled("PREDICTIVE_SCORING");
    const allowed = canSeeReport(user as Parameters<typeof canSeeReport>[0], "segment_comparison");
    const admin = isWorkspaceAdmin(user); // only admins can list partners, so only they can choose one
    const [groups, setGroups] = useState<[ComparisonGroup, ComparisonGroup]>([START, START]);
    const [lists, setLists] = useState<ComparisonLists>({});
    const [segments, setSegments] = useState<Segment[] | null>(null);
    const [state, setState] = useState<"idle" | "loading" | "error">("idle");
    const version = useRef(0);

    useEffect(() => {
        if (!allowed) return;
        let active = true;
        const take = (key: keyof ComparisonLists, rows: unknown) => { if (active && Array.isArray(rows)) setLists((current) => ({ ...current, [key]: rows })); };
        apiFetch<{ rows?: unknown }>("/reports/inbuilt/funnel-by-source-campaign").then((report) => take("segments", report?.rows)).catch(() => undefined);
        apiFetch("/users").then((rows) => take("users", rows)).catch(() => undefined);
        apiFetch("/opportunity-types").then((rows) => take("opportunityTypes", rows)).catch(() => undefined);
        if (admin) apiFetch("/partners").then((rows) => take("partners", rows)).catch(() => undefined);
        return () => { active = false; };
    }, [allowed, admin]);

    const change = (index: 0 | 1, next: ComparisonGroup) => {
        version.current += 1;
        setState("idle");
        setSegments(null);
        setGroups((current) => (index === 0 ? [next, current[1]] : [current[0], next]));
    };
    const [first, second] = groups;
    const ready = !!first.value.trim() && !!second.value.trim();
    const compare = async () => {
        const run = ++version.current;
        setState("loading");
        try {
            const params = new URLSearchParams({ levelA: first.level, dimensionA: first.dimension, valueA: first.value.trim(), levelB: second.level, dimensionB: second.dimension, valueB: second.value.trim() });
            const data = await apiFetch<{ segments?: Segment[] }>(`/reports/inbuilt/segment-comparison?${params}`);
            if (version.current !== run) return;
            setSegments(data.segments ?? []);
            setState("idle");
        } catch {
            if (version.current === run) setState("error");
        }
    };
    const table = useMemo(() => (segments ? comparisonTable(segments, lists) : null), [segments, lists]);

    if (!allowed) return <EmptyState title="You don't have access" description="Ask an admin if you need this report." />;
    return (
        <div className="min-w-0 space-y-4">
            <div className="grid gap-4 md:grid-cols-2">
                <GroupPicker title="First group" group={first} lists={lists} scoring={scoring} partners={admin} onChange={(next) => change(0, next)} />
                <GroupPicker title="Second group" group={second} lists={lists} scoring={scoring} partners={admin} onChange={(next) => change(1, next)} />
            </div>
            <Button onClick={compare} disabled={!ready || state === "loading"}>{state === "loading" ? "Comparing…" : "Compare"}</Button>
            {state === "error" ? <ErrorState description="The groups could not be compared. Your choices are kept." onRetry={compare} /> : null}
            {table ? <><ReportTable table={table} download /><p className="text-xs text-muted-foreground">Won counts records with a won deal. Won share is out of all records in the group, open ones included.</p></> : null}
        </div>
    );
}
