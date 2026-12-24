"use client";

import { useRecordAccess } from "@/hooks/use-record-access";
import { PageHeader } from "@/components/layout/page-header";

import { Fragment, useEffect, useMemo, useState, useCallback, type ReactNode } from "react";
import { apiFetch } from "@/lib/api";
import {
    closestCenter,
    DndContext,
    DragEndEvent,
    KeyboardSensor,
    PointerSensor,
    useSensor,
    useSensors,
} from "@dnd-kit/core";
import {
    arrayMove,
    SortableContext,
    sortableKeyboardCoordinates,
    useSortable,
    verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Archive, Plus, Pencil, Route, GripVertical, FlaskConical, Star, History, TriangleAlert, ChevronDown, ChevronRight, Folder as FolderIcon } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { EmptyState } from "@/components/common/empty-state";
import { RuleBuilder } from "./rule-builder";
import { describeRuleOrder, ruleSections } from "./rule-order";
import { SimulateDistributionDialog } from "@/components/admin/simulate-distribution-dialog";
import { motion } from "framer-motion";
import { fadeInUp } from "@/lib/motion";
import { cn } from "@/lib/utils";
import { useConfirm } from "@/components/common/dialogs-provider";
import { useArchiveActions } from "@/hooks/use-archive-actions";
import { ArchivedItemsSection } from "@/components/common/archived-items-section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ErrorState } from "@/components/common/error-state";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import { humanizeEnum } from "@/lib/display/status";

type RuleRowProps = {
    rule: any;
    position: number;
    warning: string | null;
    folderName?: string;
    onEdit: () => void;
    onDelete: () => void;
};

function RuleCard({ rule, position, warning, folderName, onEdit, onDelete, handle, className }: RuleRowProps & { handle?: ReactNode; className?: string }) {
    return (
        // A plain row (settings standard, 24 Dec 2026): the box is around the list, not around each rule.
        <div className={cn("flex flex-wrap items-center justify-between gap-3 bg-card px-3 py-1.5", className)}>
            <div className="flex min-w-0 flex-1 basis-52 items-center gap-3">
                {handle ?? <span className="w-[26px] shrink-0" aria-hidden />}
                <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                    <span className="sr-only">Rule </span>{position}
                </span>
                <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                        <p className="break-words text-sm font-semibold">{rule.name}</p>
                        {folderName && (
                            <Badge variant="outline" className="max-w-full gap-1 whitespace-normal break-all rounded-md">
                                <FolderIcon className="size-3" />
                                {folderName}
                            </Badge>
                        )}
                        {rule.isDefault && (
                            <Badge variant="secondary" className="gap-1 rounded-md">
                                <Star className="size-3" />
                                Default, always last
                            </Badge>
                        )}
                        <Badge tone={rule.isActive ? "success" : "neutral"}>{rule.isActive ? "Active" : "Paused"}</Badge>
                    </div>
                    {rule.description && <p className="mt-0.5 break-words text-xs text-muted-foreground">{rule.description}</p>}
                    {warning && (
                        <p className="mt-1 flex items-start gap-1.5 break-words text-xs text-status-warning-foreground">
                            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                            {warning}
                        </p>
                    )}
                </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
                <Button variant="ghost" size="icon-sm" aria-label={`Edit ${rule.name}`} onClick={onEdit}>
                    <Pencil className="size-4" />
                </Button>
                {/* Archives at once, with Undo in the message and 30 days to restore: so "Archive", not "Delete". */}
                <Button variant="ghost" size="icon-sm" aria-label={`Archive ${rule.name}`} title="Archive (can be restored for 30 days)" onClick={onDelete}>
                    <Archive className="size-4" />
                </Button>
            </div>
        </div>
    );
}

function SortableRuleRow(props: RuleRowProps) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: props.rule.id });
    const style = { transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.5 : 1, zIndex: isDragging ? 1 : 0 };

    return (
        <div ref={setNodeRef} style={style}>
            <RuleCard
                {...props}
                className={cn(isDragging && "shadow-menu")}
                handle={
                    <button
                        type="button"
                        className="cursor-grab rounded-md p-1 text-muted-foreground outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-primary/30"
                        aria-label={`Move ${props.rule.name}`}
                        {...attributes}
                        {...listeners}
                    >
                        <GripVertical size={18} />
                    </button>
                }
            />
        </div>
    );
}

const UNGROUPED = "__ungrouped__";
const ALL_FOLDERS = "__all__";

export default function AssignmentSettingsPage() {
    const confirm = useConfirm();
    const [archiveToken, setArchiveToken] = useState(0);
    const { archive } = useArchiveActions({ basePath: "/assignment/rules", archiveKind: "assignment-rule", noun: "assignment rule", onChange: () => { fetchRules(); setArchiveToken((token) => token + 1); } });
    const [rules, setRules] = useState<any[]>([]);
    const [ruleSets, setRuleSets] = useState<any[]>([]);
    const [folderFilter, setFolderFilter] = useState(ALL_FOLDERS);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [isBuilderOpen, setIsBuilderOpen] = useState(false);
    const [selectedRule, setSelectedRule] = useState<any>(null);
    const [simulateOpen, setSimulateOpen] = useState(false);
    const [historyOpen, setHistoryOpen] = useState(false);

    const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));

    const fetchRules = useCallback(async () => {
        setLoading(true);
        setLoadError(false);
        try {
            const data = await apiFetch("/assignment/rules");
            setRules(data);
        } catch (error) {
            setLoadError(true);
        } finally {
            setLoading(false);
        }
    }, []);

    const fetchRuleSets = useCallback(async () => {
        try {
            setRuleSets(await apiFetch("/assignment/rule-sets"));
        } catch {
            setRuleSets([]);
        }
    }, []);

    useEffect(() => {
        fetchRules();
        fetchRuleSets();
    }, [fetchRules, fetchRuleSets]);

    const ruleSetNameById = new Map(ruleSets.map((ruleSet) => [ruleSet.id, ruleSet.name]));
    const inFolder = (rule: any) => {
        if (folderFilter === ALL_FOLDERS) return true;
        if (folderFilter === UNGROUPED) return !rule.ruleSetId;
        return rule.ruleSetId === folderFilter;
    };
    // Numbers and warnings come from the whole list, so a folder shows each rule's real place.
    const sections = useMemo(
        () => ruleSections<any>(rules).map((section) => ({ ...section, rows: describeRuleOrder(section.rules) })),
        [rules],
    );
    const hasVisibleRules = rules.some(inFolder);

    const handleCreate = () => {
        setSelectedRule(null);
        setIsBuilderOpen(true);
    };

    const handleEdit = (rule: any) => {
        setSelectedRule(rule);
        setIsBuilderOpen(true);
    };

    // The Archive button archives the rule (decision 31): it stops assigning at once; Undo in the toast,
    // restore from Archived for 30 days.
    const handleDelete = async (id: string) => {
        const rule = rules.find((item) => item.id === id);
        if (rule) await archive({ id, name: rule.name });
    };

    const handleSave = async (ruleData: any) => {
        try {
            if (selectedRule) {
                await apiFetch(`/assignment/rules/${selectedRule.id}`, { method: "PUT", body: JSON.stringify(ruleData) });
                toast.success("Rule updated");
            } else {
                await apiFetch("/assignment/rules", { method: "POST", body: JSON.stringify(ruleData) });
                toast.success("Rule created");
            }
            fetchRules();
            fetchRuleSets();
        } catch (error) {
            toast.error("The rule could not be saved. Try again.");
            throw error;
        }
    };

    // The order on screen, top to bottom, becomes the order the rules are tried in. Default rules
    // aren't draggable: they always come last.
    const handleDragEnd = async (event: DragEndEvent) => {
        const { active, over } = event;
        if (!over || active.id === over.id) return;
        const ordered = sections.flatMap((section) => section.rules);
        const oldIndex = ordered.findIndex((rule) => rule.id === active.id);
        const newIndex = ordered.findIndex((rule) => rule.id === over.id);
        if (oldIndex < 0 || newIndex < 0) return;
        const newOrder = arrayMove(ordered, oldIndex, newIndex).map((rule, index, all) => ({ ...rule, priority: all.length - index }));
        setRules(newOrder);
        try {
            await apiFetch("/assignment/rules/reorder", {
                method: "PUT",
                body: JSON.stringify({ ids: newOrder.map((rule) => rule.id) }),
            });
        } catch {
            toast.error("The new order could not be saved.");
            fetchRules();
        }
    };

    return (
        <motion.div variants={fadeInUp} initial="initial" animate="animate" className="min-w-0">
            <PageHeader title="Assignment rules" description="Decide who gets each new lead or opportunity. Rules are tried from the top, and the first one that fits is used." secondaryActions={
                <>
                    <Select value={folderFilter} onValueChange={setFolderFilter}>
                        <SelectTrigger aria-label="Rule folder" className="w-44 max-w-full">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value={ALL_FOLDERS}>All folders</SelectItem>
                            <SelectItem value={UNGROUPED}>Ungrouped</SelectItem>
                            {ruleSets.map((ruleSet) => (
                                <SelectItem key={ruleSet.id} value={ruleSet.id}>{ruleSet.name}</SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <Button variant="outline" onClick={() => setSimulateOpen(true)}>
                        <FlaskConical className="size-4" />
                        Simulate
                    </Button>
                    <Button variant="outline" onClick={() => setHistoryOpen(true)}>
                        <History className="size-4" />
                        Simulation history
                    </Button>
                </>
            } primaryAction={
                <Button onClick={handleCreate}>
                    <Plus className="size-4" />
                    Add rule
                </Button>
            } />

            <div className="min-w-0 space-y-4">
                <div>
                    {loading ? (
                        <Skeleton className="h-32 w-full" aria-label="Loading" />
                    ) : loadError ? (
                        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">Unable to load assignment rules. <Button variant="outline" size="sm" onClick={fetchRules}>Retry</Button></div>
                    ) : !hasVisibleRules ? (
                        <EmptyState
                            icon={<Route className="size-10 text-muted-foreground opacity-50" />}
                            title={rules.length === 0 ? "No assignment rules yet" : "No rules in this folder"}
                            description={rules.length === 0 ? "Add a rule to give new leads or opportunities to people automatically." : "Choose another folder, or move a rule here by editing it."}
                        />
                    ) : (
                        <div className="space-y-4">
                            {folderFilter !== ALL_FOLDERS && (
                                <p className="px-1 text-xs text-muted-foreground">Numbers show each rule&apos;s place among all rules. Choose All folders to change the order.</p>
                            )}
                            {sections.map((section) => {
                                const rows = section.rows.filter((row) => inFolder(row.rule));
                                if (rows.length === 0) return null;
                                const rowProps = (row: (typeof rows)[number]) => ({
                                    ...row,
                                    folderName: row.rule.ruleSetId ? ruleSetNameById.get(row.rule.ruleSetId) : undefined,
                                    onEdit: () => handleEdit(row.rule),
                                    onDelete: () => handleDelete(row.rule.id),
                                });
                                // Reordering needs every rule on screen: in a folder, hidden rules would
                                // move without anyone seeing it.
                                const movable = folderFilter === ALL_FOLDERS ? rows.filter((row) => !row.rule.isDefault) : [];
                                const fixed = rows.filter((row) => !movable.includes(row));
                                return (
                                    <section key={section.entityType} aria-label={section.title} className="space-y-1.5">
                                        <h2 className="px-1 text-xs font-semibold text-muted-foreground">{section.title}</h2>
                                        <div className="overflow-hidden rounded-lg border bg-card [&>*+*]:border-t">
                                            {movable.length > 0 && (
                                                <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
                                                    <SortableContext items={movable.map((row) => row.rule.id)} strategy={verticalListSortingStrategy}>
                                                        <div className="divide-y">
                                                            {movable.map((row) => <SortableRuleRow key={row.rule.id} {...rowProps(row)} />)}
                                                        </div>
                                                    </SortableContext>
                                                </DndContext>
                                            )}
                                            {fixed.map((row) => <RuleCard key={row.rule.id} {...rowProps(row)} />)}
                                        </div>
                                    </section>
                                );
                            })}
                        </div>
                    )}
                </div>
                <ArchivedItemsSection kind="assignment-rule" basePath="/assignment/rules" noun="assignment rule" title="Archived rules" refreshToken={archiveToken} onChange={() => fetchRules()} />
            </div>

            <RuleBuilder open={isBuilderOpen} setOpen={setIsBuilderOpen} rule={selectedRule} rules={rules} onSave={handleSave} />
            <SimulateDistributionDialog open={simulateOpen} onClose={() => setSimulateOpen(false)} />
            <SimulationHistoryDialog open={historyOpen} onClose={() => setHistoryOpen(false)} rules={rules} />
        </motion.div>
    );
}

// GET /assignment/simulations caps `limit` at 100; this asks for the most it allows.
const SIMULATION_HISTORY_LIMIT = 100;

type SimulationTraceStep = {
    ruleId: string | null;
    ruleName: string | null;
    strategy: string | null;
    candidates?: Array<{ id: string; name: string | null; email: string | null; excludedReason?: string }>;
    selectedUserId: string | null;
    usedFallback: boolean;
    reason: string;
};

type DistributionSimulation = {
    id: string;
    entityType: "LEAD" | "OPPORTUNITY";
    inputRecord: Record<string, any> | null;
    draftRuleOverride: Record<string, any> | null;
    result: { assignedUserId: string | null; ruleId: string | null; strategy: string | null; reason: string } | null;
    trace: SimulationTraceStep[] | null;
    runBy: string | null;
    createdAt: string;
};

function simulationRecordLabel(simulation: DistributionSimulation) {
    const record = simulation.inputRecord ?? {};
    return record.name || record.title || record.email || (simulation.entityType === "OPPORTUNITY" ? "Untitled opportunity" : "Unnamed lead");
}

// Every run of the Simulate dialog, and every in-builder draft simulation, is saved
// (DistributionSimulation). This lists them so an admin can look back at past dry runs.
function SimulationHistoryDialog({ open, onClose, rules }: { open: boolean; onClose: () => void; rules: any[] }) {
    const { can } = useRecordAccess();
    const [entityType, setEntityType] = useState<"ALL" | "LEAD" | "OPPORTUNITY">("ALL");
    const [simulations, setSimulations] = useState<DistributionSimulation[]>([]);
    const [users, setUsers] = useState<Array<{ id: string; name?: string | null; email?: string | null }>>([]);
    const [loading, setLoading] = useState(false);
    const [loadError, setLoadError] = useState(false);
    const [reloadKey, setReloadKey] = useState(0);
    const [expandedId, setExpandedId] = useState<string | null>(null);

    useEffect(() => {
        if (!open) return;
        apiFetch<any[]>("/users").then((data) => setUsers(Array.isArray(data) ? data : [])).catch(() => setUsers([]));
    }, [open]);

    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        setLoading(true);
        setLoadError(false);
        const params = new URLSearchParams({ limit: String(SIMULATION_HISTORY_LIMIT) });
        if (entityType !== "ALL") params.set("entityType", entityType);
        apiFetch<DistributionSimulation[]>(`/assignment/simulations?${params.toString()}`, { signal: controller.signal })
            .then((data) => setSimulations(Array.isArray(data) ? data : []))
            .catch((error) => {
                if (error?.name === "AbortError") return;
                setLoadError(true);
            })
            .finally(() => {
                if (!controller.signal.aborted) setLoading(false);
            });
        return () => controller.abort();
    }, [open, entityType, reloadKey]);

    const userName = (id: string | null | undefined, simulation?: DistributionSimulation) => {
        if (!id) return null;
        const fromTrace = simulation?.trace?.flatMap((step) => step.candidates ?? []).find((candidate) => candidate.id === id);
        const user = users.find((item) => item.id === id);
        return fromTrace?.name || fromTrace?.email || user?.name || user?.email || "Unknown user";
    };
    const ruleName = (simulation: DistributionSimulation) => {
        const ruleId = simulation.result?.ruleId;
        if (!ruleId) return null;
        return rules.find((rule) => rule.id === ruleId)?.name
            ?? simulation.trace?.find((step) => step.ruleId === ruleId)?.ruleName
            ?? "Deleted rule";
    };

    return (
        <StandardDialog
            open={open}
            onClose={onClose}
            title="Simulation history"
            subtitle="Past dry runs from Simulate and the rule builder. Nothing here assigned a record."
            icon={<History className="size-5" />}
            maxWidth="md"
            fullWidth
        >
            <div className="space-y-3 pb-1">
                <div className="flex flex-wrap items-center gap-2">
                    <Select value={entityType} onValueChange={(value) => { setEntityType(value as typeof entityType); setExpandedId(null); }}>
                        <SelectTrigger aria-label="Record type" className="w-56 max-w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            <SelectItem value="ALL">Leads and opportunities</SelectItem>
                            <SelectItem value="LEAD">Leads</SelectItem>
                            <SelectItem value="OPPORTUNITY">Opportunities</SelectItem>
                        </SelectContent>
                    </Select>
                    <Button variant="outline" size="sm" onClick={() => setReloadKey((key) => key + 1)} disabled={loading}>Refresh</Button>
                </div>

                {loading ? (
                    <p className="py-4 text-center text-sm text-muted-foreground">Loading simulations…</p>
                ) : loadError ? (
                    <ErrorState variant="inline" description="Simulation history couldn't be loaded." onRetry={() => setReloadKey((key) => key + 1)} />
                ) : simulations.length === 0 ? (
                    <EmptyState
                        variant="inline"
                        icon={<FlaskConical className="size-6" />}
                        title="No simulations yet"
                        description="Run Simulate to see which rule and user a record would get."
                    />
                ) : (
                    <>
                        <div className="overflow-x-auto rounded-lg border">
                            <Table exportName={can("leads", "export") ? "Assignment log" : undefined}>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead className="w-8"><span className="sr-only">Details</span></TableHead>
                                        <TableHead>When</TableHead>
                                        <TableHead>Record</TableHead>
                                        <TableHead>Outcome</TableHead>
                                        <TableHead>Rule</TableHead>
                                        <TableHead>Run by</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody autoPage={false}>
                                    {simulations.map((simulation) => {
                                        const expanded = expandedId === simulation.id;
                                        const assignee = userName(simulation.result?.assignedUserId, simulation);
                                        return (
                                            <Fragment key={simulation.id}>
                                                <TableRow>
                                                    <TableCell>
                                                        <Button
                                                            variant="ghost"
                                                            size="icon-sm"
                                                            aria-expanded={expanded}
                                                            aria-label={expanded ? "Hide rules evaluated" : "Show rules evaluated"}
                                                            onClick={() => setExpandedId(expanded ? null : simulation.id)}
                                                        >
                                                            {expanded ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                                                        </Button>
                                                    </TableCell>
                                                    <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{formatWorkspaceDateTime(simulation.createdAt)}</TableCell>
                                                    <TableCell>
                                                        <div className="text-sm">{simulationRecordLabel(simulation)}</div>
                                                        <div className="flex flex-wrap gap-1 pt-0.5">
                                                            <Badge tone="neutral">{simulation.entityType === "OPPORTUNITY" ? "Opportunity" : "Lead"}</Badge>
                                                            {simulation.draftRuleOverride ? <Badge tone="info">Unsaved rule</Badge> : null}
                                                        </div>
                                                    </TableCell>
                                                    <TableCell className="max-w-72 whitespace-normal">
                                                        {assignee ? (
                                                            <Badge tone="success">Would assign to {assignee}</Badge>
                                                        ) : (
                                                            <Badge tone="warning">No one assigned</Badge>
                                                        )}
                                                        {simulation.result?.reason ? <div className="mt-1 break-words text-xs text-muted-foreground">{simulation.result.reason}</div> : null}
                                                    </TableCell>
                                                    <TableCell className="text-sm">
                                                        {ruleName(simulation) ?? <span className="text-muted-foreground">—</span>}
                                                        {simulation.result?.strategy ? <div className="text-xs text-muted-foreground">{humanizeEnum(simulation.result.strategy)}</div> : null}
                                                    </TableCell>
                                                    <TableCell className="text-sm">{userName(simulation.runBy) ?? "—"}</TableCell>
                                                </TableRow>
                                                {expanded ? (
                                                    <TableRow>
                                                        <TableCell colSpan={6} className="bg-muted/30 whitespace-normal">
                                                            {simulation.trace?.length ? (
                                                                <ol className="space-y-2">
                                                                    {simulation.trace.map((step, index) => (
                                                                        <li key={index} className="rounded-lg border bg-card p-3 text-sm">
                                                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                                                                <span className="font-semibold">{step.ruleName || "Unnamed rule"}</span>
                                                                                {step.selectedUserId ? (
                                                                                    <Badge tone={step.usedFallback ? "warning" : "success"}>{step.usedFallback ? "Fallback used" : "Selected"}</Badge>
                                                                                ) : (
                                                                                    <Badge tone="danger">No eligible user</Badge>
                                                                                )}
                                                                            </div>
                                                                            <p className="mt-1 text-xs text-muted-foreground">{step.reason}</p>
                                                                            {step.candidates?.length ? (
                                                                                <ul className="mt-2 space-y-0.5 text-xs text-muted-foreground">
                                                                                    {step.candidates.map((candidate) => (
                                                                                        <li key={candidate.id} className="flex flex-wrap justify-between gap-2">
                                                                                            <span>{candidate.name || candidate.email || "Unknown user"}</span>
                                                                                            {candidate.excludedReason ? <span className="text-destructive">{candidate.excludedReason}</span> : candidate.id === step.selectedUserId ? <span className="text-primary">Picked</span> : null}
                                                                                        </li>
                                                                                    ))}
                                                                                </ul>
                                                                            ) : null}
                                                                        </li>
                                                                    ))}
                                                                </ol>
                                                            ) : (
                                                                <p className="text-xs text-muted-foreground">No rules were evaluated for this run.</p>
                                                            )}
                                                        </TableCell>
                                                    </TableRow>
                                                ) : null}
                                            </Fragment>
                                        );
                                    })}
                                </TableBody>
                            </Table>
                        </div>
                        <p className="text-xs text-muted-foreground">
                            {simulations.length >= SIMULATION_HISTORY_LIMIT
                                ? `Showing the ${formatCount(SIMULATION_HISTORY_LIMIT)} most recent simulations. Older ones aren't listed here.`
                                : `${formatCount(simulations.length)} simulation${simulations.length === 1 ? "" : "s"}.`}
                        </p>
                    </>
                )}
            </div>
        </StandardDialog>
    );
}
