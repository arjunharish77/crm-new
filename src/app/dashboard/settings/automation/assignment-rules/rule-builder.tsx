"use client";

import { useState, useEffect } from "react";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { X, Users, UsersRound, Plus, Loader2 } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { RecordPicker } from "@/components/common/record-picker";
import { pickerEntity, recordApiPath } from "@/lib/pick-record";
import { toast } from "sonner";
import {
    Sheet,
    SheetContent,
    SheetHeader,
    SheetTitle,
    SheetDescription,
    SheetFooter,
} from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ConditionBuilder, type CrmCondition, type ConditionFieldOption } from "@/components/common/condition-builder";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { cn } from "@/lib/utils";
import { priorityForNewRule, type OrderedRule } from "./rule-order";

interface RuleBuilderProps {
    open: boolean;
    setOpen: (open: boolean) => void;
    rule?: any;
    /** Every rule, to place a new one first or last. */
    rules: OrderedRule[];
    onSave: (rule: any) => Promise<void>;
}

const NO_FALLBACK = "__none__";
const NO_FOLDER = "__none__";

// The editor is split into tabs so nothing needs a long scroll (UI review 23 Dec 2026, W4).
// "basics" holds the only field the server insists on (the name), so a failed save opens it.
type BuilderTab = "basics" | "who" | "conditions" | "limits" | "test";
// Above this many people the list gets a search box.
const SEARCH_USERS_FROM = 9;

const STRATEGY_HELP: Record<string, string> = {
    ROUND_ROBIN: "Each new record goes to the next person in turn.",
    LOAD_BASED: "Each new record goes to the person with the fewest open records. Closed records don't count.",
    SKILL_BASED: "People take turns among those who have every skill listed under Limits.",
    WEIGHTED: "People take turns, and a person with a bigger share gets more records.",
    STICKY_TO_OWNER: "Goes to the person who already owns the related record: the lead's owner for an opportunity, or the owner of a lead with the same email for a new lead. If that person isn't among the people chosen here, people take turns instead.",
    TERRITORY_BASED: "Uses the sales groups whose territories, states, countries or zip codes include the value of the field you name below, instead of people chosen here.",
};

const LEAD_BASE_FIELDS: ConditionFieldOption[] = [
    { key: "source", label: "Source", type: "select", options: ["Partner", "Google Ads", "Website", "Referral", "Direct", "Portal", "FORM"] },
    { key: "status", label: "Status", type: "select", options: [] },
    { key: "company", label: "Company", type: "text" },
    { key: "score", label: "Score", type: "number" },
];

const OPPORTUNITY_BASE_FIELDS: ConditionFieldOption[] = [
    { key: "amount", label: "Amount", type: "number" },
    { key: "priority", label: "Priority", type: "select", options: ["LOW", "MEDIUM", "HIGH"] },
];

export function RuleBuilder({ open, setOpen, rule, rules, onSave }: RuleBuilderProps) {
    const [form, setForm] = useState<any>({
        name: "",
        description: "",
        entityType: "LEAD",
        type: "ROUND_ROBIN",
        place: "last",
        isActive: true,
        isDefault: false,
        ruleSetId: undefined,
    });
    const [config, setConfig] = useState<any>({
        userPool: [],
        salesGroupId: undefined,
        fallbackUserId: undefined,
        conditions: [] as CrmCondition[],
        maxAssignmentsPerUser: undefined,
        maxAssignmentsPerWindow: undefined,
        windowPeriod: "DAY",
        activeFrom: undefined,
        activeUntil: undefined,
        requiredSkills: [],
        userWeights: {},
        territoryField: undefined,
    });
    const [newSkillTag, setNewSkillTag] = useState("");
    const [targetType, setTargetType] = useState<"USER_POOL" | "SALES_GROUP">("USER_POOL");

    const [users, setUsers] = useState<any[]>([]);
    const [salesGroups, setSalesGroups] = useState<any[]>([]);
    const [ruleSets, setRuleSets] = useState<any[]>([]);
    const [newFolderName, setNewFolderName] = useState("");
    const [customFields, setCustomFields] = useState<ConditionFieldOption[]>([]);
    const [opportunityTypes, setOpportunityTypes] = useState<any[]>([]);

    const [tab, setTab] = useState<BuilderTab>("basics");
    const [userSearch, setUserSearch] = useState("");
    const [nameMissing, setNameMissing] = useState(false);
    const [saveError, setSaveError] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        if (open) {
            apiFetch("/users").then(setUsers).catch(() => toast.error("Failed to load users"));
            apiFetch("/sales-groups").then(setSalesGroups).catch(() => toast.error("Failed to load sales groups"));
            apiFetch("/opportunity-types").then(setOpportunityTypes).catch(() => setOpportunityTypes([]));
        }
    }, [open]);

    useEffect(() => {
        if (!open) return;
        apiFetch(`/assignment/rule-sets?entityType=${form.entityType}`).then(setRuleSets).catch(() => setRuleSets([]));
        apiFetch(`/custom-fields?objectType=${form.entityType}`)
            .then((fields: any[]) => setCustomFields(fields.map((field) => ({
                key: field.key,
                label: field.label,
                type: field.fieldType === "NUMBER" ? "number" : field.fieldType === "DATE" ? "date" : field.fieldType === "CHECKBOX" ? "boolean" : field.options?.length ? "select" : "text",
                options: field.options,
            }))))
            .catch(() => setCustomFields([]));
    }, [open, form.entityType]);

    // The workspace's statuses; an archived one a saved condition still uses stays, marked.
    const statusOptions = useLeadStatusOptions(config.conditions);
    const baseFields = form.entityType === "OPPORTUNITY"
        ? OPPORTUNITY_BASE_FIELDS
        : LEAD_BASE_FIELDS.map((field) => (field.key === "status" ? { ...field, options: statusOptions } : field));
    const opportunityFields: ConditionFieldOption[] = form.entityType === "OPPORTUNITY"
        ? [
            { key: "stageId", label: "Stage", type: "select", options: opportunityTypes.flatMap((type) => (type.stages ?? []).map((stage: any) => ({ value: stage.id, label: `${type.name}: ${stage.name}` }))) },
            { key: "opportunityTypeId", label: "Opportunity type", type: "select", options: opportunityTypes.map((type) => ({ value: type.id, label: type.name })) },
        ]
        : [];
    const conditionFields: ConditionFieldOption[] = [...baseFields, ...opportunityFields, ...customFields];

    // Initialize from existing rule
    useEffect(() => {
        setTab("basics");
        setUserSearch("");
        setNameMissing(false);
        setSaveError(null);
        if (rule) {
            setForm({
                name: rule.name,
                description: rule.description || "",
                entityType: rule.entityType,
                type: rule.type,
                isActive: rule.isActive,
                isDefault: Boolean(rule.isDefault),
                ruleSetId: rule.ruleSetId ?? undefined,
            });

            const ruleConfig = rule.config || {};
            if (ruleConfig.salesGroupId) {
                setTargetType("SALES_GROUP");
                setConfig({ ...ruleConfig, userPool: [] }); // Clear pool if group used
            } else {
                setTargetType("USER_POOL");
                setConfig({ ...ruleConfig, salesGroupId: undefined });
            }
        } else {
            // Reset for new rule
            setForm({
                name: "",
                description: "",
                entityType: "LEAD",
                type: "ROUND_ROBIN",
                place: "last",
                isActive: true,
                isDefault: false,
                ruleSetId: undefined,
            });
            setConfig({
                userPool: [],
                salesGroupId: undefined,
                fallbackUserId: undefined,
                conditions: [],
                maxAssignmentsPerUser: undefined,
                maxAssignmentsPerWindow: undefined,
                windowPeriod: "DAY",
                activeFrom: undefined,
                activeUntil: undefined,
                requiredSkills: [],
                userWeights: {},
                territoryField: undefined,
            });
            setTargetType("USER_POOL");
        }
    }, [rule, open]);

    const handleSave = async () => {
        // The name is the one thing a rule can't be saved without. It sits on the first tab, so
        // open that tab and say so instead of failing while another tab is showing.
        if (!String(form.name ?? "").trim()) {
            setTab("basics");
            setNameMissing(true);
            setSaveError("Give the rule a name before saving.");
            window.setTimeout(() => document.getElementById("rule-name-input")?.focus(), 0);
            return;
        }

        const { place, ...fields } = form;
        const payload: any = { ...fields, config: { ...config } };
        // The order is changed by dragging in the list; only a new rule gets a place here.
        if (!rule) payload.priority = priorityForNewRule(rules, form.entityType, place === "first" ? "first" : "last");

        // Clean up config based on type
        if (targetType === "SALES_GROUP") {
            delete payload.config.userPool;
        } else {
            delete payload.config.salesGroupId;
        }

        setSaving(true);
        setSaveError(null);
        try {
            await onSave(payload);
            setOpen(false);
        } catch (error) {
            // The page shows a message too; this one stays in the editor whichever tab is open.
            setSaveError("The rule could not be saved. Check each tab and try again.");
        } finally {
            setSaving(false);
        }
    };

    const handleClose = () => setOpen(false);

    const createFolder = async () => {
        if (!newFolderName.trim()) return;
        try {
            const created = await apiFetch<any>("/assignment/rule-sets", {
                method: "POST",
                body: JSON.stringify({ name: newFolderName.trim(), entityType: form.entityType }),
            });
            setRuleSets((prev) => [...prev, created]);
            setForm({ ...form, ruleSetId: created.id });
            setNewFolderName("");
            toast.success("Folder created");
        } catch (error: any) {
            toast.error(error?.message || "Failed to create folder");
        }
    };

    const addSkill = () => {
        if (!newSkillTag.trim()) return;
        setConfig({ ...config, requiredSkills: [...new Set([...(config.requiredSkills ?? []), newSkillTag.trim()])] });
        setNewSkillTag("");
    };

    // In-builder simulation: run the exact production matching logic against a real sample
    // record using THIS unsaved form/config, without saving anything or touching any real
    // rule's round-robin cursor / weighted fairness credit. See distribution-engine.ts's
    // simulateDistribution(draftRule) for the read-only server side of this.
    const [selectedRecordId, setSelectedRecordId] = useState("");
    const [simulating, setSimulating] = useState(false);
    const [simulationResult, setSimulationResult] = useState<any>(null);

    const changeTab = (value: string) => {
        // A result from before the rule was edited would mislead, so the test tab starts clean.
        if (value === "test" && tab !== "test") setSimulationResult(null);
        setTab(value as BuilderTab);
    };

    const buildDraftRule = () => {
        const targets: any[] = [];
        if (targetType === "USER_POOL") {
            for (const userId of config.userPool ?? []) {
                targets.push({ userId, isPoolMember: true, isFallback: userId === config.fallbackUserId, weight: config.userWeights?.[userId] ?? null });
            }
        }
        if (config.fallbackUserId && !targets.some((target) => target.userId === config.fallbackUserId)) {
            targets.push({ userId: config.fallbackUserId, isPoolMember: false, isFallback: true, weight: null });
        }

        return {
            entityType: form.entityType,
            strategy: form.type,
            targetGroupId: targetType === "SALES_GROUP" ? config.salesGroupId : null,
            territoryField: config.territoryField || null,
            targets,
            conditions: form.isDefault ? [] : (config.conditions ?? []).filter((condition: CrmCondition) => condition.field),
            quota: {
                maxAssignmentsPerUser: config.maxAssignmentsPerUser || null,
                maxAssignmentsPerWindow: config.maxAssignmentsPerWindow || null,
                windowPeriod: config.windowPeriod || null,
            },
            availability: {
                activeFrom: config.activeFrom || null,
                activeUntil: config.activeUntil || null,
                requiredSkills: config.requiredSkills ?? [],
            },
        };
    };

    const runSimulation = async () => {
        if (!selectedRecordId) { toast.error("Select a sample record first"); return; }
        const entity = form.entityType === "OPPORTUNITY" ? "OPPORTUNITY" : "LEAD";
        setSimulating(true);
        setSimulationResult(null);
        try {
            const record = await apiFetch<any>(recordApiPath(entity, selectedRecordId));
            const outcome = await apiFetch<any>("/assignment/simulate", {
                method: "POST",
                body: JSON.stringify({ entityType: form.entityType, record, draftRule: buildDraftRule() }),
            });
            setSimulationResult(outcome);
        } catch (error: any) {
            toast.error(error?.message || "Simulation failed");
        } finally {
            setSimulating(false);
        }
    };

    const recordWord = form.entityType === "OPPORTUNITY" ? "opportunities" : "leads";
    const usedConditions = form.isDefault ? 0 : (config.conditions ?? []).filter((condition: CrmCondition) => condition.field).length;
    const chosenUsers: string[] = config.userPool ?? [];
    const userQuery = userSearch.trim().toLowerCase();
    const visibleUsers = userQuery
        ? users.filter((u) => `${u.name ?? ""} ${u.email ?? ""}`.toLowerCase().includes(userQuery))
        : users;

    return (
        <Sheet open={open} onOpenChange={setOpen}>
            <SheetContent
                side="right"
                showCloseButton={false}
                className="w-full min-w-0 gap-0 sm:max-w-[600px] md:max-w-[800px]"
            >
                <SheetHeader className="flex-row items-center justify-between gap-3 border-b px-4 py-3">
                    <div className="min-w-0">
                        <SheetTitle className="text-base">
                            {rule ? "Edit assignment rule" : "Create assignment rule"}
                        </SheetTitle>
                        <SheetDescription>
                            Choose which {recordWord} this rule takes and who gets them.
                        </SheetDescription>
                    </div>
                    <Button variant="ghost" size="icon" aria-label="Close rule editor" onClick={handleClose}>
                        <X className="size-4" />
                    </Button>
                </SheetHeader>

                <Tabs value={tab} onValueChange={changeTab} className="flex min-h-0 min-w-0 flex-1 flex-col">
                    <div className="space-y-2 border-b px-4 py-2">
                        {saveError && (
                            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-sm text-destructive">
                                {saveError}
                            </p>
                        )}
                        <TabsList aria-label="Parts of the rule">
                            <TabsTrigger value="basics">Basics</TabsTrigger>
                            <TabsTrigger value="who">Who gets it</TabsTrigger>
                            <TabsTrigger value="conditions">
                                Conditions
                                {usedConditions > 0 && <span className="ml-1.5 rounded-full bg-primary/10 px-1.5 text-xs tabular-nums text-primary">{usedConditions}</span>}
                            </TabsTrigger>
                            <TabsTrigger value="limits">Limits</TabsTrigger>
                            <TabsTrigger value="test">Try it</TabsTrigger>
                        </TabsList>
                    </div>

                    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto p-4">
                        <TabsContent value="basics" className="mt-0 space-y-3">
                            <div className="grid gap-3 sm:grid-cols-3">
                                <div className="space-y-1.5 sm:col-span-2">
                                    <Label htmlFor="rule-name-input">Rule name</Label>
                                    <Input
                                        id="rule-name-input"
                                        placeholder="e.g. Website leads, north region"
                                        value={form.name}
                                        aria-invalid={nameMissing || undefined}
                                        aria-describedby={nameMissing ? "rule-name-error" : undefined}
                                        onChange={(e) => {
                                            setForm({ ...form, name: e.target.value });
                                            if (nameMissing) { setNameMissing(false); setSaveError(null); }
                                        }}
                                    />
                                    {nameMissing && <p id="rule-name-error" className="text-xs text-destructive">A rule needs a name.</p>}
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="rule-record-type">Record type</Label>
                                    <Select
                                        value={form.entityType}
                                        onValueChange={(value) => { setForm({ ...form, entityType: value, ruleSetId: undefined }); setSelectedRecordId(""); setSimulationResult(null); }}
                                    >
                                        <SelectTrigger id="rule-record-type" className="w-full">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="LEAD">Lead</SelectItem>
                                            <SelectItem value="OPPORTUNITY">Opportunity</SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                            </div>

                            <div className="space-y-1.5">
                                <Label htmlFor="rule-description-input">Description</Label>
                                <Textarea
                                    id="rule-description-input"
                                    placeholder="When this rule should run and who should receive the record"
                                    rows={2}
                                    value={form.description}
                                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                                />
                            </div>

                            <div className="grid gap-3 sm:grid-cols-2">
                                <div className="space-y-1.5">
                                    <Label htmlFor="rule-folder">Folder</Label>
                                    <Select
                                        value={form.ruleSetId ?? NO_FOLDER}
                                        onValueChange={(value) => setForm({ ...form, ruleSetId: value === NO_FOLDER ? undefined : value })}
                                    >
                                        <SelectTrigger id="rule-folder" className="w-full">
                                            <SelectValue placeholder="Ungrouped" />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value={NO_FOLDER}><em>Ungrouped</em></SelectItem>
                                            {ruleSets.map((ruleSet) => (
                                                <SelectItem key={ruleSet.id} value={ruleSet.id}>{ruleSet.name}</SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="rule-new-folder">Or add a folder</Label>
                                    <div className="flex gap-2">
                                        <Input
                                            id="rule-new-folder"
                                            placeholder="New folder name"
                                            value={newFolderName}
                                            onChange={(e) => setNewFolderName(e.target.value)}
                                            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); createFolder(); } }}
                                        />
                                        <Button type="button" variant="outline" disabled={!newFolderName.trim()} onClick={createFolder}>Add</Button>
                                    </div>
                                </div>
                            </div>

                            <div className="grid gap-3 sm:grid-cols-3">
                                <div className="space-y-1.5">
                                    <Label htmlFor="rule-place">Place in the order</Label>
                                    {form.isDefault ? (
                                        <p id="rule-place" className="text-sm text-muted-foreground">Always last, because it is the default rule.</p>
                                    ) : rule ? (
                                        <p id="rule-place" className="text-sm text-muted-foreground">Drag the rule in the list to change when it is tried.</p>
                                    ) : (
                                        <Select value={form.place ?? "last"} onValueChange={(value) => setForm({ ...form, place: value })}>
                                            <SelectTrigger id="rule-place" className="w-full">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="last">After the other rules</SelectItem>
                                                <SelectItem value="first">Before the other rules</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    )}
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="rule-active-from-input">Active from</Label>
                                    <Input
                                        id="rule-active-from-input"
                                        type="date"
                                        value={config.activeFrom ?? ""}
                                        onChange={(e) => setConfig({ ...config, activeFrom: e.target.value || undefined })}
                                    />
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="rule-active-until-input">Active until</Label>
                                    <Input
                                        id="rule-active-until-input"
                                        type="date"
                                        value={config.activeUntil ?? ""}
                                        onChange={(e) => setConfig({ ...config, activeUntil: e.target.value || undefined })}
                                    />
                                </div>
                            </div>
                            <p className="text-xs text-muted-foreground">
                                The dates are optional. Leave either one blank for no limit on that side; outside them the rule is skipped.
                            </p>

                            <div className="flex items-start gap-2.5 rounded-lg border p-3">
                                <Switch id="rule-default" className="mt-0.5" checked={Boolean(form.isDefault)} onCheckedChange={(checked) => setForm({ ...form, isDefault: checked })} />
                                <div className="min-w-0">
                                    <Label htmlFor="rule-default">Default rule</Label>
                                    <p className="text-xs text-muted-foreground">
                                        Takes everything the other rules didn&apos;t, so it is always tried last and has no conditions. There is one for leads and one for opportunities: if another rule is the default now, it becomes an ordinary rule just above this one, so pause it or give it conditions.
                                    </p>
                                </div>
                            </div>
                        </TabsContent>

                        <TabsContent value="who" className="mt-0 space-y-3">
                            <div className="space-y-1.5">
                                <Label htmlFor="rule-strategy">Assignment strategy</Label>
                                <Select
                                    value={form.type}
                                    onValueChange={(value) => setForm({ ...form, type: value })}
                                >
                                    <SelectTrigger id="rule-strategy" aria-describedby="rule-strategy-help" className="w-full sm:w-72">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="ROUND_ROBIN">Round robin</SelectItem>
                                        <SelectItem value="LOAD_BASED">Load based</SelectItem>
                                        <SelectItem value="SKILL_BASED">Skill based</SelectItem>
                                        <SelectItem value="WEIGHTED">Weighted round robin</SelectItem>
                                        <SelectItem value="STICKY_TO_OWNER">Account/owner affinity</SelectItem>
                                        <SelectItem value="TERRITORY_BASED">Territory based</SelectItem>
                                    </SelectContent>
                                </Select>
                                <p id="rule-strategy-help" className="text-xs text-muted-foreground">{STRATEGY_HELP[form.type] ?? ""}</p>
                            </div>

                            {form.type === "TERRITORY_BASED" ? (
                                <div className="space-y-1.5">
                                    <Label htmlFor="rule-territory-field">Territory field</Label>
                                    <Input
                                        id="rule-territory-field"
                                        className="sm:w-72"
                                        placeholder="e.g. state, or a custom field key"
                                        value={config.territoryField ?? ""}
                                        onChange={(e) => setConfig({ ...config, territoryField: e.target.value || undefined })}
                                    />
                                    <p className="text-xs text-muted-foreground">
                                        The record field whose value is matched against each sales group&apos;s territories, states, countries and zip codes.
                                    </p>
                                </div>
                            ) : (
                                <div className="space-y-2">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div role="group" aria-label="Who can receive the record" className="flex flex-wrap gap-2">
                                            <Button
                                                type="button"
                                                aria-pressed={targetType === "USER_POOL"}
                                                variant={targetType === "USER_POOL" ? "default" : "outline"}
                                                onClick={() => setTargetType("USER_POOL")}
                                            >
                                                <Users className="size-4" />
                                                Specific users
                                            </Button>
                                            <Button
                                                type="button"
                                                aria-pressed={targetType === "SALES_GROUP"}
                                                variant={targetType === "SALES_GROUP" ? "default" : "outline"}
                                                onClick={() => setTargetType("SALES_GROUP")}
                                            >
                                                <UsersRound className="size-4" />
                                                Sales group
                                            </Button>
                                        </div>
                                        {targetType === "USER_POOL" && (
                                            <span className="text-xs text-muted-foreground" aria-live="polite">{chosenUsers.length} selected</span>
                                        )}
                                    </div>

                                    {targetType === "USER_POOL" ? (
                                        <div className="space-y-2">
                                            {users.length >= SEARCH_USERS_FROM && (
                                                <Input
                                                    type="search"
                                                    aria-label="Search people"
                                                    placeholder="Search people"
                                                    value={userSearch}
                                                    onChange={(e) => setUserSearch(e.target.value)}
                                                />
                                            )}
                                            <div role="group" aria-label="Select users" className="max-h-[240px] overflow-y-auto rounded-md border p-2">
                                                {visibleUsers.length === 0 ? (
                                                    <p className="px-1.5 py-1 text-sm text-muted-foreground">{users.length === 0 ? "No users to choose from." : "No one matches that search."}</p>
                                                ) : (
                                                    <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                                                        {visibleUsers.map((u) => (
                                                            <div key={u.id} className="flex items-center gap-2 rounded px-1.5 py-1 text-sm hover:bg-accent">
                                                                <label className="flex min-w-0 flex-1 items-center gap-2">
                                                                    <Checkbox
                                                                        checked={chosenUsers.includes(u.id)}
                                                                        onCheckedChange={(checked) => {
                                                                            const pool = config.userPool || [];
                                                                            if (checked) {
                                                                                setConfig({ ...config, userPool: [...pool, u.id] });
                                                                            } else {
                                                                                const weights = { ...(config.userWeights || {}) };
                                                                                delete weights[u.id];
                                                                                setConfig({ ...config, userPool: pool.filter((id: string) => id !== u.id), userWeights: weights });
                                                                            }
                                                                        }}
                                                                    />
                                                                    <span className="truncate">{u.name || u.email}</span>
                                                                </label>
                                                                {form.type === "WEIGHTED" && chosenUsers.includes(u.id) && (
                                                                    <Input aria-label={`Share for ${u.name || u.email}`}
                                                                        type="number"
                                                                        min={1}
                                                                        className="h-7 w-16 shrink-0"
                                                                        placeholder="1"
                                                                        value={config.userWeights?.[u.id] ?? ""}
                                                                        onChange={(e) => {
                                                                            const weights = { ...(config.userWeights || {}) };
                                                                            const parsed = Number(e.target.value);
                                                                            if (e.target.value && parsed > 0) weights[u.id] = parsed;
                                                                            else delete weights[u.id];
                                                                            setConfig({ ...config, userWeights: weights });
                                                                        }}
                                                                    />
                                                                )}
                                                            </div>
                                                        ))}
                                                    </div>
                                                )}
                                            </div>
                                            {form.type === "WEIGHTED" && (
                                                <p className="text-xs text-muted-foreground">
                                                    The number is the share of records each person receives, compared with the others. Blank means 1, an equal share.
                                                </p>
                                            )}
                                        </div>
                                    ) : (
                                        <div className="space-y-1.5">
                                            <Label htmlFor="rule-sales-group">Sales group</Label>
                                            <Select
                                                value={config.salesGroupId || ""}
                                                onValueChange={(value) => setConfig({ ...config, salesGroupId: value })}
                                            >
                                                <SelectTrigger id="rule-sales-group" className="w-full sm:w-72">
                                                    <SelectValue placeholder="Select sales group" />
                                                </SelectTrigger>
                                                <SelectContent>
                                                    {salesGroups.map((g) => (
                                                        <SelectItem key={g.id} value={g.id}>
                                                            {g.name} ({g._count?.members || 0} members)
                                                        </SelectItem>
                                                    ))}
                                                </SelectContent>
                                            </Select>
                                        </div>
                                    )}
                                </div>
                            )}

                            <div className="space-y-1.5 border-t pt-3">
                                <Label htmlFor="rule-fallback-user">Fallback user</Label>
                                <Select
                                    value={config.fallbackUserId || NO_FALLBACK}
                                    onValueChange={(value) =>
                                        setConfig({ ...config, fallbackUserId: value === NO_FALLBACK ? undefined : value })
                                    }
                                >
                                    <SelectTrigger id="rule-fallback-user" aria-describedby="rule-fallback-help" className="w-full sm:w-72">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={NO_FALLBACK}>
                                            <em>No fallback</em>
                                        </SelectItem>
                                        {users.map((u) => (
                                            <SelectItem key={u.id} value={u.id}>{u.name || u.email}</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <p id="rule-fallback-help" className="text-xs text-muted-foreground">
                                    Gets the record when the rule fits but nobody above can take it.
                                </p>
                            </div>
                        </TabsContent>

                        <TabsContent value="conditions" className="mt-0 space-y-3">
                            {(form.isDefault || usedConditions === 0) && (
                                <p className="text-sm text-muted-foreground">
                                    {form.isDefault
                                        ? "Not used: a default rule takes everything that reaches it."
                                        : "Without conditions this rule takes everything that reaches it, so the rules below it are never used."}
                                </p>
                            )}
                            <div className={cn(form.isDefault && "pointer-events-none opacity-50")} inert={form.isDefault || undefined}>
                                <ConditionBuilder
                                    title="Rule criteria"
                                    description="Every condition must match before this rule is used. You can use this record type's own fields and its custom fields."
                                    fields={conditionFields}
                                    conditions={config.conditions ?? []}
                                    onChange={(conditions) => setConfig({ ...config, conditions })}
                                />
                            </div>
                        </TabsContent>

                        <TabsContent value="limits" className="mt-0 space-y-3">
                            <p className="text-xs text-muted-foreground">
                                All optional. People marked unavailable in their profile are always skipped; these limits come on top of that. The working hours and limits in Settings › Agent capacity count here too.
                            </p>
                            <div className="grid gap-3 sm:grid-cols-2">
                                <div className="space-y-1.5">
                                    <Label htmlFor="rule-max-open">Max open records per user</Label>
                                    <Input
                                        id="rule-max-open"
                                        type="number"
                                        min={0}
                                        placeholder="No limit"
                                        value={config.maxAssignmentsPerUser ?? ""}
                                        onChange={(e) => setConfig({ ...config, maxAssignmentsPerUser: e.target.value ? Number(e.target.value) : undefined })}
                                    />
                                    <p className="text-xs text-muted-foreground">
                                        Closed records don&apos;t count. If everyone is already at this number, the limit is ignored for that record so it is still assigned.
                                    </p>
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="rule-max-new">Max new assignments per period</Label>
                                    <div className="flex gap-2">
                                        <Input
                                            id="rule-max-new"
                                            type="number"
                                            min={0}
                                            placeholder="No limit"
                                            value={config.maxAssignmentsPerWindow ?? ""}
                                            onChange={(e) => setConfig({ ...config, maxAssignmentsPerWindow: e.target.value ? Number(e.target.value) : undefined })}
                                        />
                                        <Select
                                            value={config.windowPeriod ?? "DAY"}
                                            onValueChange={(value) => setConfig({ ...config, windowPeriod: value })}
                                        >
                                            <SelectTrigger aria-label="Period" className="w-32 shrink-0">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="DAY">per day</SelectItem>
                                                <SelectItem value="WEEK">per week</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                    <p className="text-xs text-muted-foreground">
                                        How many new records this rule gives one person in the last 24 hours or 7 days, whatever their open count. Also ignored once everyone has reached it.
                                    </p>
                                </div>
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="rule-skill">Required skills</Label>
                                <div className="flex gap-2 sm:w-1/2 sm:pr-1.5">
                                    <Input
                                        id="rule-skill"
                                        placeholder="e.g. spanish"
                                        value={newSkillTag}
                                        onChange={(e) => setNewSkillTag(e.target.value)}
                                        onKeyDown={(e) => {
                                            if (e.key !== "Enter" || !newSkillTag.trim()) return;
                                            e.preventDefault();
                                            addSkill();
                                        }}
                                    />
                                    <Button aria-label="Add skill" type="button" variant="outline" size="icon" className="shrink-0" onClick={addSkill}>
                                        <Plus className="size-4" />
                                    </Button>
                                </div>
                                {(config.requiredSkills ?? []).length > 0 && (
                                    <div className="flex flex-wrap gap-1.5 pt-1">
                                        {config.requiredSkills.map((skill: string) => (
                                            <Badge key={skill} variant="secondary" className="gap-1 rounded-md">
                                                {skill}
                                                <button aria-label={`Remove ${skill}`} type="button" className="rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => setConfig({ ...config, requiredSkills: config.requiredSkills.filter((s: string) => s !== skill) })}>
                                                    <X className="size-3" />
                                                </button>
                                            </Badge>
                                        ))}
                                    </div>
                                )}
                                <p className="text-xs text-muted-foreground">A person must have every skill listed here to receive the record.</p>
                            </div>
                        </TabsContent>

                        <TabsContent value="test" className="mt-0 space-y-3">
                            <div>
                                <p className="text-sm font-semibold">Simulate this draft</p>
                                <p className="text-xs text-muted-foreground">
                                    Try this unsaved rule on a sample record. Nothing is saved and nobody is assigned.
                                </p>
                            </div>
                            <div className="flex gap-2">
                                <div className="min-w-0 flex-1">
                                    <Label htmlFor="rule-simulate-record" className="sr-only">Sample record</Label>
                                    <RecordPicker key={form.entityType} id="rule-simulate-record" entity={pickerEntity(form.entityType === "OPPORTUNITY" ? "OPPORTUNITY" : "LEAD")} value={selectedRecordId || null} onChange={(id) => setSelectedRecordId(id ?? "")} placeholder="Search for a sample record" />
                                </div>
                                <Button type="button" disabled={!selectedRecordId || simulating} onClick={runSimulation}>
                                    {simulating ? <Loader2 className="size-4 animate-spin" /> : "Run"}
                                </Button>
                            </div>

                            {simulationResult && (
                                <Alert variant={simulationResult.result?.assignedUserId ? "default" : "destructive"}>
                                    <AlertDescription>
                                        <p className="font-medium">{simulationResult.result?.reason}</p>
                                        {simulationResult.result?.assignedUserId && (
                                            <p className="text-xs text-muted-foreground">
                                                Would assign to: {users.find((u) => u.id === simulationResult.result.assignedUserId)?.name ?? simulationResult.result.assignedUserId}
                                            </p>
                                        )}
                                        {Array.isArray(simulationResult.trace?.[0]?.candidates) && simulationResult.trace[0].candidates.length > 0 && (
                                            <ul className="mt-2 space-y-0.5 text-xs">
                                                {simulationResult.trace[0].candidates.map((candidate: any) => (
                                                    <li key={candidate.id}>
                                                        {candidate.name ?? candidate.id}
                                                        {candidate.excludedReason ? ` — excluded: ${candidate.excludedReason}` : candidate.id === simulationResult.result.assignedUserId ? " — selected" : ""}
                                                    </li>
                                                ))}
                                            </ul>
                                        )}
                                    </AlertDescription>
                                </Alert>
                            )}
                        </TabsContent>
                    </div>
                </Tabs>

                <SheetFooter className="flex-row flex-wrap justify-end gap-2 border-t px-4 py-3">
                    <Button variant="outline" onClick={handleClose}>
                        Cancel
                    </Button>
                    <Button disabled={saving} onClick={handleSave}>
                        {saving ? "Saving…" : "Save rule"}
                    </Button>
                </SheetFooter>
            </SheetContent>
        </Sheet>
    );
}
