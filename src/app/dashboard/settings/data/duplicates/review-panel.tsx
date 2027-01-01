"use client";
import { ModuleGate } from "@/components/common/module-gate";
import { PanelHeader } from "@/components/layout/panel-header";
import { SegmentedControl } from "@/components/common/page-tabs";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { GitMerge, History, RefreshCw, ShieldOff, Sparkles } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { formatCount } from "@/lib/display/format";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { Card, CardContent } from "@/components/ui/card";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { formatWorkspaceRelativeTime } from "@/lib/date-format";
import { MergeDialog } from "./merge-dialog";

type EntityType = "LEAD" | "OPPORTUNITY" | "CASE";

type MatchRule = {
    id: string;
    entityType: EntityType;
    ruleType: "EXACT_EMAIL" | "EXACT_PHONE" | "FUZZY_NAME" | "SAME_REQUESTER_EMAIL_OPEN";
    threshold: number | null;
    isActive: boolean;
};

type MatchRecord = { id: string; name?: string; title?: string; email?: string; phone?: string; company?: string; leadId?: string; caseNumber?: number; subject?: string; requesterEmail?: string };

type DedupeMatch = {
    id: string;
    entityType: EntityType;
    recordIds: string[];
    matchedRuleType: string;
    matchScore: number | null;
    status: "PENDING" | "MERGED" | "DISMISSED";
    records: MatchRecord[];
    createdAt: string;
};

type MergeAudit = {
    id: string;
    entityType: EntityType;
    survivorId: string;
    loserId: string;
    mergedBy: string;
    unmergedAt: string | null;
    createdAt: string;
};

const RULE_LABELS: Record<MatchRule["ruleType"] | "MANUAL", string> = {
    MANUAL: "Picked by an admin",
    EXACT_EMAIL: "Exact email match",
    EXACT_PHONE: "Exact phone match",
    FUZZY_NAME: "Fuzzy name match",
    SAME_REQUESTER_EMAIL_OPEN: "Same requester email, both still open",
};

function recordLabel(record: MatchRecord, entityType: EntityType) {
    if (entityType === "LEAD") return `${record.name ?? "(no name)"} · ${record.email ?? record.phone ?? "no contact info"}`;
    if (entityType === "CASE") return `Case #${record.caseNumber ?? "?"} · ${record.subject ?? "(no subject)"}`;
    return `${record.title ?? "(no title)"}`;
}

function DedupePanel({ entityType }: { entityType: EntityType }) {
    const [rules, setRules] = useState<MatchRule[]>([]);
    const [matches, setMatches] = useState<DedupeMatch[]>([]);
    // Five groups at a time keeps the tab near one screen; the newest scan starts at the first page.
    const matchPages = usePagedList(matches, 5);
    const [audits, setAudits] = useState<MergeAudit[]>([]);
    const [loading, setLoading] = useState(true);
    const [scanning, setScanning] = useState(false);
    const [survivorByMatch, setSurvivorByMatch] = useState<Record<string, string>>({});
    const [busyMatchId, setBusyMatchId] = useState<string | null>(null);
    const [merging, setMerging] = useState<{ match: DedupeMatch; otherId: string } | null>(null);
    const [showHistory, setShowHistory] = useState(false);
    const [undoing, setUndoing] = useState<string | null>(null);
    // By merge: the details somebody changed after it, which undoing it left alone.
    const [keptByMerge, setKeptByMerge] = useState<Record<string, string[]>>({});
    const keepOf = (match: DedupeMatch) => survivorByMatch[match.id] ?? match.recordIds[0];

    const entityRules = rules.filter((r) => r.entityType === entityType);

    const nextSignal = useAbortableRequest();
    const load = () => {
        const signal = nextSignal();
        setLoading(true);
        Promise.all([
            apiFetch<MatchRule[]>("/dedupe/rules", { signal }),
            apiFetch<DedupeMatch[]>(`/dedupe/matches?entityType=${entityType}&status=PENDING`, { signal }),
            apiFetch<MergeAudit[]>(`/dedupe/audits?entityType=${entityType}`, { signal }),
        ])
            .then(([ruleData, matchData, auditData]) => {
                if (signal.aborted) return;
                setRules(Array.isArray(ruleData) ? ruleData : []);
                setMatches(Array.isArray(matchData) ? matchData : []);
                setAudits(Array.isArray(auditData) ? auditData : []);
            })
            .catch(() => { if (!signal.aborted) toast.error("The duplicates couldn't be loaded"); })
            .finally(() => { if (!signal.aborted) setLoading(false); });
    };

    useEffect(load, [entityType]);

    // Where the last scan stopped. A changed rule starts from the first name again.
    const goOn = useRef<{ entityType: string; next: number } | null>(null);

    const toggleRule = async (rule: MatchRule, isActive: boolean) => {
        goOn.current = null;
        try {
            await apiFetch(`/dedupe/rules/${rule.id}`, { method: "PATCH", body: JSON.stringify({ isActive }) });
            setRules((current) => current.map((r) => (r.id === rule.id ? { ...r, isActive } : r)));
        } catch (error: any) {
            toast.error(error?.message || "Failed to update rule");
        }
    };

    const updateThreshold = async (rule: MatchRule, threshold: number) => {
        goOn.current = null;
        try {
            await apiFetch(`/dedupe/rules/${rule.id}`, { method: "PATCH", body: JSON.stringify({ threshold }) });
            setRules((current) => current.map((r) => (r.id === rule.id ? { ...r, threshold } : r)));
        } catch (error: any) {
            toast.error(error?.message || "Failed to update threshold");
        }
    };

    const runScan = async () => {
        setScanning(true);
        try {
            const from = goOn.current?.entityType === entityType ? goOn.current.next : 0;
            const result = await apiFetch<{ candidatesFound: number; more: boolean; next?: number }>("/dedupe/scan", { method: "POST", body: JSON.stringify({ entityType, from }) });
            goOn.current = result.next ? { entityType, next: result.next } : null;
            const found = result.candidatesFound ? `${formatCount(result.candidatesFound)} new possible ${result.candidatesFound === 1 ? "duplicate" : "duplicates"} found` : result.more ? "Nothing new so far" : "No new duplicates found";
            toast.success(found, result.more ? { description: "There is more to look through. Run the scan again to go on from here." } : undefined);
            load();
        } catch (error: any) {
            toast.error(error?.message || "Failed to run scan");
        } finally {
            setScanning(false);
        }
    };

    const dismissMatch = async (matchId: string) => {
        setBusyMatchId(matchId);
        try {
            await apiFetch(`/dedupe/matches/${matchId}/dismiss`, { method: "POST" });
            toast.success("Marked as not a duplicate");
            setMatches((current) => current.filter((m) => m.id !== matchId));
        } catch (error: any) {
            toast.error(error?.message || "Failed to dismiss match");
        } finally {
            setBusyMatchId(null);
        }
    };

    const unmerge = async (audit: MergeAudit) => {
        setUndoing(audit.id);
        try {
            const { kept } = await apiFetch<{ kept: Array<{ key: string; label: string }> }>(`/dedupe/unmerge/${audit.id}`, { method: "POST" });
            if (kept.length) setKeptByMerge((current) => ({ ...current, [audit.id]: kept.map((field) => field.label) }));
            toast.success("Merge undone", kept.length ? { description: "Some details were changed after the merge. They stay as they are, and are listed in the merge history." } : undefined);
            load();
        } catch (error: any) {
            toast.error(error?.message || "The merge couldn't be undone");
        } finally {
            setUndoing(null);
        }
    };

    return (
        <div className="space-y-4">
            {merging ? <MergeDialog matchId={merging.match.id} keepId={keepOf(merging.match)} otherId={merging.otherId} onClose={() => setMerging(null)} onMerged={() => { setMerging(null); load(); }} /> : null}
            {/* What counts as a duplicate, on one line, with the scan beside it. */}
            <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2 rounded-lg border bg-card px-3 py-2">
                <span className="flex items-center gap-1.5 text-sm font-semibold"><Sparkles className="size-4 text-primary" />Match rules</span>
                {entityRules.map((rule) => (
                    <span key={rule.id} className="flex items-center gap-2 text-sm">
                        <Switch aria-label={`${RULE_LABELS[rule.ruleType]} rule is on`} checked={rule.isActive} onCheckedChange={(checked) => toggleRule(rule, checked)} />
                        {RULE_LABELS[rule.ruleType]}
                        {rule.ruleType === "FUZZY_NAME" && (
                            <>
                                <Label className="text-xs text-muted-foreground">at least</Label>
                                <Input aria-label="Similarity threshold"
                                    type="number"
                                    min={0.5}
                                    max={1}
                                    step={0.05}
                                    className="h-7 w-20"
                                    defaultValue={rule.threshold ?? 0.85}
                                    onBlur={(e) => updateThreshold(rule, Number(e.target.value))}
                                />
                            </>
                        )}
                    </span>
                ))}
                <Button variant="outline" size="sm" className="ml-auto" onClick={runScan} disabled={scanning}>
                    <RefreshCw className={scanning ? "size-3.5 animate-spin" : "size-3.5"} />
                    {scanning ? "Scanning…" : "Run scan"}
                </Button>
            </div>

            {loading ? (
                <p className="text-sm text-muted-foreground">Loading…</p>
            ) : matches.length === 0 ? (
                <Card className="p-4 text-center text-sm text-muted-foreground">
                    No pending duplicates to review. Choose Run scan to check for new ones.
                </Card>
            ) : (
                <div className="space-y-2">
                    {matchPages.items.map((match) => (
                        <Card key={match.id} className="py-0">
                            <CardContent className="space-y-1.5 p-3">
                                <div className="flex items-center justify-between">
                                    <Badge variant="outline">{RULE_LABELS[match.matchedRuleType as MatchRule["ruleType"]] ?? match.matchedRuleType}</Badge>
                                    {match.matchScore !== null && (
                                        <span className="text-xs text-muted-foreground">{Math.round(match.matchScore * 100)}% similar</span>
                                    )}
                                </div>
                                <RadioGroup
                                    value={keepOf(match)}
                                    onValueChange={(value) => setSurvivorByMatch((current) => ({ ...current, [match.id]: value }))}
                                >
                                    {match.records.map((record) => (
                                        <div key={record.id} className="flex min-h-8 items-center gap-2 border-b last:border-0">
                                            <RadioGroupItem value={record.id} id={`${match.id}-${record.id}`} />
                                            <Label htmlFor={`${match.id}-${record.id}`} className="flex-1 cursor-pointer text-sm font-normal">
                                                {recordLabel(record, entityType)}
                                            </Label>
                                            {match.records.length > 2 && record.id !== keepOf(match) ? (
                                                <Button variant="outline" size="sm" onClick={() => setMerging({ match, otherId: record.id })} aria-label={`Compare and merge ${recordLabel(record, entityType)}`}>Compare</Button>
                                            ) : null}
                                        </div>
                                    ))}
                                </RadioGroup>
                                <p className="text-xs text-muted-foreground">The selected record stays. {match.records.length > 2 ? "Records are merged two at a time: run the scan again for the rest." : "Next you choose which values to keep."}</p>
                                <div className="flex justify-end gap-2">
                                    <Button variant="outline" size="sm" onClick={() => dismissMatch(match.id)} disabled={busyMatchId === match.id}>
                                        <ShieldOff className="size-3.5" />
                                        Not a duplicate
                                    </Button>
                                    {match.records.length === 2 ? (
                                        <Button size="sm" onClick={() => setMerging({ match, otherId: match.records.find((record) => record.id !== keepOf(match))!.id })} disabled={busyMatchId === match.id}>
                                            <GitMerge className="size-3.5" />
                                            Compare and merge
                                        </Button>
                                    ) : null}
                                </div>
                            </CardContent>
                        </Card>
                    ))}
                    <ListPager paging={matchPages} label="Duplicates to review" />
                </div>
            )}

            <Card>
                <CardContent className="p-4">
                    <button
                        type="button"
                        onClick={() => setShowHistory((v) => !v)}
                        className="flex w-full items-center justify-between text-sm font-bold"
                    >
                        <span className="flex items-center gap-2">
                            <History className="size-4" />
                            Merge history
                        </span>
                        <Badge variant="outline">{audits.length}</Badge>
                    </button>
                    {showHistory && (
                        <div className="mt-3 space-y-2">
                            {audits.length === 0 ? (
                                <p className="text-sm text-muted-foreground">No merges yet.</p>
                            ) : (
                                audits.map((audit) => (
                                    <div key={audit.id} className="flex items-center justify-between gap-3 rounded-lg border p-2.5 text-xs">
                                        <div className="min-w-0">
                                            <p>Merged {formatWorkspaceRelativeTime(audit.createdAt)}</p>
                                            <p className="text-muted-foreground">Record {audit.loserId.slice(0, 8)} was merged into {audit.survivorId.slice(0, 8)}</p>
                                            {keptByMerge[audit.id] ? <p role="status" className="mt-1">Changed since the merge, so kept on the record that stayed: {keptByMerge[audit.id].join(", ")}.</p> : null}
                                        </div>
                                        {audit.unmergedAt ? (
                                            <Badge variant="secondary">Undone</Badge>
                                        ) : (
                                            <Button variant="outline" size="sm" onClick={() => unmerge(audit)} isLoading={undoing === audit.id} disabled={undoing !== null}>Undo</Button>
                                        )}
                                    </div>
                                ))
                            )}
                        </div>
                    )}
                </CardContent>
            </Card>
        </div>
    );
}

function DedupeMergeCenterPageContent({ embedded }: { embedded?: boolean }) {
    const [entityType, setEntityType] = useState<"LEAD" | "OPPORTUNITY" | "CASE">("LEAD");
    return (
        <div className="space-y-4">
            <PanelHeader embedded={embedded} title="Review and merge" description="Find and merge duplicate leads, opportunities and cases. A merge can be undone from the merge history: the record that is merged in can be brought back." />

            <SegmentedControl
                label="Record type"
                value={entityType}
                onChange={setEntityType}
                options={[{ value: "LEAD", label: "Leads" }, { value: "OPPORTUNITY", label: "Opportunities" }, { value: "CASE", label: "Cases" }]}
            />
            <DedupePanel key={entityType} entityType={entityType} />
        </div>
    );
}

export function DuplicateReviewPanel({ embedded }: { embedded?: boolean }) {
    return <ModuleGate moduleKey="DATA_PLATFORM" name="Data Platform"><DedupeMergeCenterPageContent embedded={embedded} /></ModuleGate>;
}
