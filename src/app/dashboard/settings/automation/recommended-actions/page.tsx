"use client";

import { PageHeader } from "@/components/layout/page-header";

import { useCallback, useEffect, useState } from "react";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { apiFetch } from "@/lib/api";
import { useAbortableRequest } from "@/hooks/use-abortable-request";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Card } from "@/components/ui/card";
import { IconButton } from "@/components/ui/icon-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Section } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { SettingsSections } from "@/components/layout/settings-sections";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ConditionBuilder, type ConditionFieldOption, type CrmCondition } from "@/components/common/condition-builder";
import { TableSkeleton } from "@/components/common/skeletons";
import { EmptyState } from "@/components/common/empty-state";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { withoutModelScoreFields } from "@/lib/display/score";
import { Archive, Plus, Pencil } from "lucide-react";
import { toast } from "sonner";
import { useArchiveActions } from "@/hooks/use-archive-actions";
import { ArchivedItemsSection } from "@/components/common/archived-items-section";

type Module = "LEAD" | "OPPORTUNITY";

type Strategy = {
    id: string;
    targetModule: Module;
    name: string;
    isActive: boolean;
    maxVisibleRecommendationsPerUser: number;
    cooldownHours: number;
    dailyActionCapPerUser: number;
    suppressionConditions: { conditions: CrmCondition[]; conditionLogic: "AND" | "OR" };
};

type Rule = {
    id: string;
    name: string;
    actionType: string;
    eligibilityConditions: { conditions: CrmCondition[]; conditionLogic: "AND" | "OR" };
    actionConfig: Record<string, unknown>;
    basePriority: number;
    businessValue: number;
    priority: number;
    isActive: boolean;
    requiresApproval: boolean;
};

const ACTION_TYPES = [
    { value: "CREATE_TASK", label: "Create task" },
    { value: "CALL_LEAD", label: "Call lead" },
    { value: "SEND_EMAIL", label: "Send email (creates a reminder task)" },
    { value: "SEND_WHATSAPP", label: "Send WhatsApp (creates a reminder task)" },
    { value: "SEND_SMS", label: "Send SMS (creates a reminder task)" },
    { value: "ASSIGN_OWNER", label: "Reassign owner" },
    { value: "ADD_TO_LIST", label: "Add to a list" },
    { value: "UPDATE_FIELD", label: "Update field" },
    { value: "SCHEDULE_ACTIVITY", label: "Schedule activity" },
    { value: "ESCALATE_TO_MANAGER", label: "Escalate to manager" },
    { value: "DO_NOTHING", label: "Do nothing" },
];

const CONDITION_FIELDS: Record<Module, ConditionFieldOption[]> = {
    LEAD: [
        { key: "status", label: "Lead status", type: "select", options: [] },
        { key: "source", label: "Lead source", type: "text" },
        { key: "predictiveScore.scoreBand", label: "Score band", type: "select", options: ["HOT", "WARM", "COLD", "RISK"] },
        { key: "predictiveScore.conversionProbability", label: "Conversion probability", type: "number" },
        { key: "predictiveScore.stallRisk", label: "Stall risk", type: "number" },
        { key: "ownerId", label: "Owner", type: "select", options: [] },
    ],
    OPPORTUNITY: [
        { key: "stageId", label: "Stage", type: "select", options: [] },
        { key: "amount", label: "Amount", type: "number" },
        { key: "priority", label: "Priority", type: "select", options: ["LOW", "MEDIUM", "HIGH", "URGENT"] },
        { key: "predictiveScore.scoreBand", label: "Score band", type: "select", options: ["HOT", "WARM", "COLD", "RISK"] },
        { key: "predictiveScore.winProbability", label: "Win probability", type: "number" },
        { key: "predictiveScore.stallRisk", label: "Stall risk", type: "number" },
        { key: "ownerId", label: "Owner", type: "select", options: [] },
    ],
};

type Choice = { value: string; label: string };

// People, stages and lists by name, so nobody has to look up an ID. A list that couldn't be loaded leaves a text box.
function useRuleChoices(module: Module) {
    const [choices, setChoices] = useState<{ ownerId: Choice[]; stageId: Choice[]; lists: Choice[] | null }>({ ownerId: [], stageId: [], lists: null });
    useEffect(() => {
        const controller = new AbortController();
        const load = (path: string, read: (rows: any[]) => Partial<typeof choices>, failed: Partial<typeof choices> = {}) =>
            apiFetch<any[]>(path, { signal: controller.signal })
                .then((rows) => read(Array.isArray(rows) ? rows : []))
                .catch(() => failed)
                .then((patch) => { if (!controller.signal.aborted) setChoices((current) => ({ ...current, ...patch })); });
        load("/users", (rows) => ({ ownerId: rows.map((person) => ({ value: person.id, label: person.name || person.email })) }));
        // Only a list people choose the leads for: a smart list is filled by its filters.
        if (module === "LEAD") load("/lead-lists", (rows) => ({ lists: rows.filter((list) => list.type === "STATIC").map((list) => ({ value: list.id, label: list.name })) }), { lists: [] });
        else load("/opportunity-types", (rows) => ({ stageId: rows.flatMap((type) => (type.stages ?? []).map((stage: any) => ({ value: stage.id, label: `${type.name}: ${stage.name}` }))) }));
        return () => controller.abort();
    }, [module]);
    return choices;
}

function conditionFieldsFor(module: Module, scoring: boolean, choices: ReturnType<typeof useRuleChoices>, statusOptions: Choice[]): ConditionFieldOption[] {
    return withoutModelScoreFields(CONDITION_FIELDS[module], scoring).map((field) =>
        field.key === "status" ? { ...field, options: statusOptions } : field.key === "ownerId" || field.key === "stageId" ? { ...field, options: choices[field.key] } : field);
}

type ConditionGroup = { conditions: CrmCondition[]; conditionLogic: "AND" | "OR" };

const DEFAULT_CONDITION_GROUP: ConditionGroup = { conditions: [], conditionLogic: "AND" };

const EMPTY_RULE_FORM: {
    name: string;
    actionType: string;
    eligibilityConditions: ConditionGroup;
    actionConfig: Record<string, unknown>;
    basePriority: number;
    businessValue: number;
    priority: number;
    isActive: boolean;
    requiresApproval: boolean;
} = {
    name: "",
    actionType: "CREATE_TASK",
    eligibilityConditions: DEFAULT_CONDITION_GROUP,
    actionConfig: {},
    basePriority: 50,
    businessValue: 0,
    priority: 0,
    isActive: true,
    requiresApproval: false,
};

// A rule keeps the list it was saved with, also when that list is gone.
function listOptions(lists: Choice[] | null, chosen: unknown): Choice[] {
    const known = lists ?? [];
    if (typeof chosen !== "string" || !chosen || known.some((list) => list.value === chosen)) return known;
    return [...known, { value: chosen, label: lists === null ? "Loading…" : "A list that no longer exists" }];
}

const LOAD_ERROR = (retry: () => void) => <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">Unable to load recommendation settings. <Button variant="outline" size="sm" onClick={retry}>Retry</Button></div>;
const actionLabel = (value: string) => (ACTION_TYPES.find((option) => option.value === value)?.label ?? value).replace(/ \(.*\)$/, "");

// The rules of one module as a table; a rule is added and edited in a window.
function RulesPanel({ module, refreshToken, onArchived }: { module: Module; refreshToken: number; onArchived: () => void }) {
    const { archive } = useArchiveActions({ basePath: "/next-best-action/rules", archiveKind: "recommended-action-rule", noun: "rule", onChange: () => { fetchRules(); onArchived(); } });
    const [rules, setRules] = useState<Rule[]>([]);
    const [loadError, setLoadError] = useState(false);
    const [loading, setLoading] = useState(true);
    const [ruleDialogOpen, setRuleDialogOpen] = useState(false);
    const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
    const [form, setForm] = useState(EMPTY_RULE_FORM);
    const statusOptions = useLeadStatusOptions(form);
    const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    const choices = useRuleChoices(module);
    const conditionFields = conditionFieldsFor(module, modelScoringOn, choices, statusOptions);

    const nextSignal = useAbortableRequest();
    const fetchRules = useCallback(async () => {
        const signal = nextSignal();
        setLoadError(false);
        try {
            const rulesData = await apiFetch<Rule[]>(`/next-best-action/strategies/${module}/rules`, { signal });
            setRules(Array.isArray(rulesData) ? rulesData : []);
        } catch {
            if (!signal.aborted) setLoadError(true);
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    }, [module, nextSignal]);

    // Also after a rule is restored from the archive (`refreshToken`).
    useEffect(() => {
        fetchRules();
    }, [fetchRules, refreshToken]);

    const openCreateRule = () => {
        setEditingRuleId(null);
        setForm(EMPTY_RULE_FORM);
        setRuleDialogOpen(true);
    };

    const openEditRule = (rule: Rule) => {
        setEditingRuleId(rule.id);
        setForm({
            name: rule.name,
            actionType: rule.actionType,
            eligibilityConditions: rule.eligibilityConditions ?? DEFAULT_CONDITION_GROUP,
            actionConfig: rule.actionConfig ?? {},
            basePriority: rule.basePriority,
            businessValue: rule.businessValue,
            priority: rule.priority,
            isActive: rule.isActive,
            requiresApproval: Boolean(rule.requiresApproval),
        });
        setRuleDialogOpen(true);
    };

    const saveRule = async () => {
        if (!form.name.trim()) {
            toast.error("Rule name is required");
            return;
        }
        try {
            if (editingRuleId) {
                await apiFetch(`/next-best-action/rules/${editingRuleId}`, { method: "PATCH", body: JSON.stringify(form) });
            } else {
                await apiFetch(`/next-best-action/strategies/${module}/rules`, { method: "POST", body: JSON.stringify(form) });
            }
            toast.success("Rule saved");
            setRuleDialogOpen(false);
            fetchRules();
        } catch (error: any) {
            toast.error(error.message || "Failed to save rule");
        }
    };

    // Archive at once (decision 31): Undo in the toast, restore from Archived rules for 30 days.
    const archiveRule = async (rule: Rule) => { await archive({ id: rule.id, name: rule.name }); };

    if (loading) return <TableSkeleton rows={4} columns={4} />;
    if (loadError) return LOAD_ERROR(() => { setLoading(true); fetchRules(); });

    const addButton = <Button onClick={openCreateRule}><Plus className="size-4" />Add rule</Button>;
    return (
        <div className="min-w-0">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 text-sm text-muted-foreground">Each rule recommends one action for {module === "LEAD" ? "leads" : "opportunities"} that match its conditions. The highest priority is shown first.</p>
                {addButton}
            </div>
            {rules.length === 0 ? (
                <EmptyState variant="inline" title="No rules yet" description={`Add a rule to start recommending actions for ${module === "LEAD" ? "leads" : "opportunities"}.`} />
            ) : (
                <Card className="gap-0 overflow-hidden py-0">
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Rule</TableHead>
                                <TableHead>Action</TableHead>
                                <TableHead className="text-right">Base priority</TableHead>
                                <TableHead className="text-right">Business value</TableHead>
                                <TableHead>State</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {rules.map((rule) => (
                                <TableRow key={rule.id}>
                                    <TableCell className="w-full max-w-0">
                                        <div className="flex min-w-0 items-center gap-2">
                                            <span className="min-w-0 truncate font-medium">{rule.name}</span>
                                            {rule.requiresApproval ? <Badge tone="warning">Needs manager approval</Badge> : null}
                                        </div>
                                    </TableCell>
                                    <TableCell>{actionLabel(rule.actionType)}</TableCell>
                                    <TableCell className="text-right">{rule.basePriority}</TableCell>
                                    <TableCell className="text-right">{rule.businessValue}</TableCell>
                                    <TableCell><StatusBadge tone={rule.isActive ? "success" : "neutral"} label={rule.isActive ? "Active" : "Inactive"} /></TableCell>
                                    <TableCell className="py-0.5">
                                        <div className="flex items-center justify-end gap-0.5">
                                            <IconButton label={`Edit ${rule.name}`} onClick={() => openEditRule(rule)}><Pencil className="size-4" /></IconButton>
                                            <IconButton label={`Archive ${rule.name}`} onClick={() => archiveRule(rule)} className="text-muted-foreground"><Archive className="size-4" /></IconButton>
                                        </div>
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </Card>
            )}

            <StandardDialog
                open={ruleDialogOpen}
                onClose={() => setRuleDialogOpen(false)}
                title={editingRuleId ? "Edit rule" : "Add rule"}
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setRuleDialogOpen(false)}>Cancel</Button>
                        <Button onClick={saveRule}>Save rule</Button>
                    </>
                }
            >
                <div className="space-y-4">
                    <div className="space-y-1.5">
                        <Label htmlFor={`nba-rule-name-${module}`}>Rule name</Label>
                        <Input id={`nba-rule-name-${module}`} value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor={`nba-action-type-${module}`}>Action type</Label>
                        <Select value={form.actionType} onValueChange={(value) => setForm((f) => ({ ...f, actionType: value }))}>
                            <SelectTrigger id={`nba-action-type-${module}`} className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                {ACTION_TYPES.filter((option) => module === "LEAD" || option.value !== "ADD_TO_LIST" || form.actionType === "ADD_TO_LIST").map((option) => (
                                    <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                    <ConditionBuilder
                        title="Eligibility conditions"
                        description="A record must match these to be considered for this rule."
                        fields={conditionFields}
                        conditions={form.eligibilityConditions.conditions}
                        logic={form.eligibilityConditions.conditionLogic}
                        onLogicChange={(conditionLogic) => setForm((f) => ({ ...f, eligibilityConditions: { ...f.eligibilityConditions, conditionLogic } }))}
                        onChange={(conditions) => setForm((f) => ({ ...f, eligibilityConditions: { ...f.eligibilityConditions, conditions } }))}
                    />
                    <div className="grid min-w-0 gap-3 sm:grid-cols-3">
                        <div className="space-y-1.5">
                            <Label htmlFor={`nba-base-priority-${module}`}>Base priority (0-100)</Label>
                            <Input id={`nba-base-priority-${module}`} type="number" value={form.basePriority} onChange={(e) => setForm((f) => ({ ...f, basePriority: Number(e.target.value) || 0 }))} />
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor={`nba-business-value-${module}`}>Business value</Label>
                            <Input id={`nba-business-value-${module}`} type="number" value={form.businessValue} onChange={(e) => setForm((f) => ({ ...f, businessValue: Number(e.target.value) || 0 }))} />
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor={`nba-tie-break-priority-${module}`}>Tie-break Priority</Label>
                            <Input id={`nba-tie-break-priority-${module}`} type="number" value={form.priority} onChange={(e) => setForm((f) => ({ ...f, priority: Number(e.target.value) || 0 }))} />
                        </div>
                    </div>
                    {(form.actionType === "CREATE_TASK" || form.actionType === "SCHEDULE_ACTIVITY") && (
                        <div className="space-y-1.5">
                            <Label>{form.actionType === "CREATE_TASK" ? "Task Title (optional)" : "Notes (optional)"}</Label>
                            <Input aria-label={form.actionType === "CREATE_TASK" ? "Task Title (optional)" : "Notes (optional)"}
                                value={(form.actionConfig.taskTitle as string) || (form.actionConfig.notes as string) || ""}
                                onChange={(e) =>
                                    setForm((f) => ({
                                        ...f,
                                        actionConfig: { ...f.actionConfig, [form.actionType === "CREATE_TASK" ? "taskTitle" : "notes"]: e.target.value },
                                    }))
                                }
                            />
                        </div>
                    )}
                    {form.actionType === "UPDATE_FIELD" && (
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1.5">
                                <Label htmlFor={`nba-field-key-${module}`}>Field key</Label>
                                <Input id={`nba-field-key-${module}`}
                                    value={(form.actionConfig.fieldKey as string) || ""}
                                    onChange={(e) => setForm((f) => ({ ...f, actionConfig: { ...f.actionConfig, fieldKey: e.target.value } }))}
                                />
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor={`nba-field-value-${module}`}>Field value</Label>
                                <Input id={`nba-field-value-${module}`}
                                    value={(form.actionConfig.fieldValue as string) || ""}
                                    onChange={(e) => setForm((f) => ({ ...f, actionConfig: { ...f.actionConfig, fieldValue: e.target.value } }))}
                                />
                            </div>
                        </div>
                    )}
                    {form.actionType === "ADD_TO_LIST" && (
                        <div className="space-y-1.5">
                            <Label htmlFor={`nba-list-id-${module}`}>List</Label>
                            <Select value={(form.actionConfig.listId as string) || ""} onValueChange={(listId) => setForm((f) => ({ ...f, actionConfig: { ...f.actionConfig, listId } }))}>
                                <SelectTrigger id={`nba-list-id-${module}`} className="w-full"><SelectValue placeholder={choices.lists === null ? "Loading…" : "Choose a list"} /></SelectTrigger>
                                <SelectContent>
                                    {listOptions(choices.lists, form.actionConfig.listId).map((list) => <SelectItem key={list.value} value={list.value}>{list.label}</SelectItem>)}
                                </SelectContent>
                            </Select>
                            <p className="text-xs text-muted-foreground">{choices.lists?.length === 0 ? "There is no list to choose. Make one on the Lists page that isn't filled by filters." : "Lists filled by filters aren't shown: leads can't be added to them by hand."}</p>
                        </div>
                    )}
                    <label className="flex items-center gap-2 text-sm font-medium">
                        <Switch checked={form.isActive} onCheckedChange={(checked) => setForm((f) => ({ ...f, isActive: checked }))} />
                        Active
                    </label>
                    <div className="rounded-lg border p-3">
                        <label className="flex items-center gap-2 text-sm font-medium">
                            <Switch
                                checked={form.requiresApproval}
                                onCheckedChange={(checked) => setForm((f) => ({ ...f, requiresApproval: checked }))}
                            />
                            Requires manager approval
                        </label>
                        <p className="mt-1 text-xs text-muted-foreground">
                            Recommendations from this rule go to the record owner&apos;s manager first, instead of straight to the owner. The owner only sees it once approved.
                        </p>
                    </div>
                </div>
            </StandardDialog>
        </div>
    );
}

// What applies to every rule of a module: whether recommendations run, how many, how often, and who is left out.
// Each value saves as it is changed, as before.
function LimitsPanel({ module }: { module: Module }) {
    const [strategy, setStrategy] = useState<Strategy | null>(null);
    const [loadError, setLoadError] = useState(false);
    const [loading, setLoading] = useState(true);
    const [savingStrategy, setSavingStrategy] = useState(false);
    const statusOptions = useLeadStatusOptions(strategy?.suppressionConditions ?? null);
    const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    const conditionFields = conditionFieldsFor(module, modelScoringOn, useRuleChoices(module), statusOptions);
    const noun = module === "LEAD" ? "leads" : "opportunities";

    const nextSignal = useAbortableRequest();
    const fetchStrategy = useCallback(async () => {
        const signal = nextSignal();
        setLoadError(false);
        try {
            setStrategy((await apiFetch<Strategy | null>(`/next-best-action/strategies/${module}`, { signal })) ?? null);
        } catch {
            if (!signal.aborted) setLoadError(true);
        } finally {
            if (!signal.aborted) setLoading(false);
        }
    }, [module, nextSignal]);

    useEffect(() => {
        fetchStrategy();
    }, [fetchStrategy]);

    const strategyOrDefault: Omit<Strategy, "id" | "targetModule"> = strategy ?? {
        name: `${module === "LEAD" ? "Lead" : "Opportunity"} Next-Best-Action Strategy`,
        isActive: true,
        maxVisibleRecommendationsPerUser: 5,
        cooldownHours: 24,
        dailyActionCapPerUser: 20,
        suppressionConditions: DEFAULT_CONDITION_GROUP,
    };

    const saveStrategy = async (patch: Partial<Omit<Strategy, "id" | "targetModule">>) => {
        setSavingStrategy(true);
        try {
            const updated = await apiFetch<Strategy>(`/next-best-action/strategies/${module}`, {
                method: "PUT",
                body: JSON.stringify({ ...strategyOrDefault, ...patch }),
            });
            setStrategy(updated);
            toast.success("Strategy saved");
        } catch (error: any) {
            toast.error(error.message || "Failed to save strategy");
        } finally {
            setSavingStrategy(false);
        }
    };

    if (loading) return <TableSkeleton rows={3} columns={2} />;
    if (loadError) return LOAD_ERROR(() => { setLoading(true); fetchStrategy(); });

    return (
        <Section
            layout="split"
            title={module === "LEAD" ? "Leads" : "Opportunities"}
            description={`For every ${module === "LEAD" ? "lead" : "opportunity"} rule. A change is saved at once.`}
        >
            <label className="flex items-center gap-2 text-sm font-medium">
                <Switch
                    checked={strategyOrDefault.isActive}
                    disabled={savingStrategy}
                    onCheckedChange={(checked) => saveStrategy({ isActive: checked })}
                />
                Recommend actions for {noun}
            </label>
            <div className="flex flex-wrap gap-x-5 gap-y-3">
                <div className="space-y-1">
                    <Label htmlFor={`nba-max-visible-recommendations-user-${module}`}>Shown at once, per person</Label>
                    <Input id={`nba-max-visible-recommendations-user-${module}`}
                        type="number"
                        className="w-24"
                        defaultValue={strategyOrDefault.maxVisibleRecommendationsPerUser}
                        onBlur={(e) => saveStrategy({ maxVisibleRecommendationsPerUser: Number(e.target.value) || 5 })}
                    />
                </div>
                <div className="space-y-1">
                    <Label htmlFor={`nba-cooldown-hours-${module}`}>Cooldown (hours)</Label>
                    <Input id={`nba-cooldown-hours-${module}`}
                        type="number"
                        className="w-24"
                        defaultValue={strategyOrDefault.cooldownHours}
                        onBlur={(e) => saveStrategy({ cooldownHours: Number(e.target.value) || 0 })}
                    />
                </div>
                <div className="space-y-1">
                    <Label htmlFor={`nba-daily-action-cap-user-${module}`}>Actions a day, per person</Label>
                    <Input id={`nba-daily-action-cap-user-${module}`}
                        type="number"
                        className="w-24"
                        defaultValue={strategyOrDefault.dailyActionCapPerUser}
                        onBlur={(e) => saveStrategy({ dailyActionCapPerUser: Number(e.target.value) || 1 })}
                    />
                </div>
            </div>
            <ConditionBuilder
                title="Never recommend when"
                description="For example, people who asked not to be contacted."
                fields={conditionFields}
                conditions={strategyOrDefault.suppressionConditions?.conditions ?? []}
                logic={strategyOrDefault.suppressionConditions?.conditionLogic ?? "AND"}
                onLogicChange={(conditionLogic) =>
                    saveStrategy({ suppressionConditions: { conditions: strategyOrDefault.suppressionConditions?.conditions ?? [], conditionLogic } })
                }
                onChange={(conditions) =>
                    saveStrategy({ suppressionConditions: { conditions, conditionLogic: strategyOrDefault.suppressionConditions?.conditionLogic ?? "AND" } })
                }
            />
        </Section>
    );
}

// One topic at a time (settings standard, 24 Dec 2026): the lead rules, the opportunity rules, or the limits.
// The archived rules of both modules are one list, shown once under the rules.
export default function NextBestActionAdminPage() {
    const moduleEnabled = useModuleEnabled("NEXT_BEST_ACTION");
    const [archiveToken, setArchiveToken] = useState(0);
    const [restoreToken, setRestoreToken] = useState(0);
    const [section, setSection] = useState("lead-rules");

    if (!moduleEnabled) {
        return (
            <div className="min-w-0">
                <EmptyState title="Recommended actions aren't turned on" description="Ask Unnatify to turn them on for this workspace." />
            </div>
        );
    }

    const archived = () => setArchiveToken((token) => token + 1);
    return (
        <div className="min-w-0">
            <PageHeader title="Recommended actions" description="Rules that suggest the next thing to do on a lead or an opportunity, and how many suggestions people get." />
            <SettingsSections
                label="Recommended actions"
                onValueChange={setSection}
                sections={[
                    { id: "lead-rules", label: "Lead rules", content: <RulesPanel module="LEAD" refreshToken={restoreToken} onArchived={archived} /> },
                    { id: "opportunity-rules", label: "Opportunity rules", content: <RulesPanel module="OPPORTUNITY" refreshToken={restoreToken} onArchived={archived} /> },
                    { id: "limits", label: "Limits", content: <Card className="gap-0 px-4 py-1"><LimitsPanel module="LEAD" /><LimitsPanel module="OPPORTUNITY" /></Card> },
                ]}
            />
            <div className="mt-4" hidden={section === "limits"}>
                <ArchivedItemsSection kind="recommended-action-rule" basePath="/next-best-action/rules" noun="rule" title="Archived rules" refreshToken={archiveToken} onChange={() => setRestoreToken((token) => token + 1)} />
            </div>
        </div>
    );
}
