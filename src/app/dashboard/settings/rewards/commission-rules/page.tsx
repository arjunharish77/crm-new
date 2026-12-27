"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { currencySymbol, formatMoney } from "@/lib/display/format";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { IconButton } from "@/components/ui/icon-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { StatusBadge } from "@/components/common/status-badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Archive, Plus, Pencil } from "lucide-react";
import { toast } from "sonner";
import { TableSkeleton } from "@/components/common/skeletons";
import { EmptyState } from "@/components/common/empty-state";
import { useFeature } from "@/components/auth/feature-gate";
import { ConditionBuilder, type ConditionFieldOption, type CrmCondition } from "@/components/common/condition-builder";
import { useConfirm } from "@/components/common/dialogs-provider";
import { useArchiveActions } from "@/hooks/use-archive-actions";
import { useLeadStatusOptions } from "@/hooks/use-lead-status-options";
import { ArchivedItemsSection } from "@/components/common/archived-items-section";

type CommissionRule = {
    id: string;
    name: string;
    partnerId: string | null;
    opportunityTypeId: string | null;
    conditions?: { logic?: string; conditions?: CrmCondition[] };
    ruleType: "FLAT" | "PERCENTAGE";
    value: number;
    priority: number;
    isActive: boolean;
};

const emptyForm = {
    name: "",
    partnerId: "",
    opportunityTypeId: "",
    ruleType: "PERCENTAGE" as "FLAT" | "PERCENTAGE",
    value: 0,
    priority: 0,
    isActive: true,
    conditions: [] as CrmCondition[],
    conditionLogic: "AND" as "AND" | "OR",
};

export default function CommissionRulesPage() {
    const confirm = useConfirm();
    const [archiveToken, setArchiveToken] = useState(0);
    const { archive } = useArchiveActions({ basePath: "/commission-rules", archiveKind: "commission-rule", noun: "commission rule", onChange: () => { fetchAll(); setArchiveToken((token) => token + 1); } });
    const payoutsEnabled = useFeature("payoutsEnabled");
    const [rules, setRules] = useState<CommissionRule[]>([]);
    const [partners, setPartners] = useState<any[]>([]);
    const [opportunityTypes, setOpportunityTypes] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [dialogOpen, setDialogOpen] = useState(false);
    const [editing, setEditing] = useState<CommissionRule | null>(null);
    const [form, setForm] = useState(emptyForm);
    const statusOptions = useLeadStatusOptions(form);
    const [saving, setSaving] = useState(false);

    const fetchAll = useCallback(async () => {
        setLoading(true);
        setLoadError(false);
        try {
            const [rulesData, partnersData, typesData] = await Promise.all([
                apiFetch<CommissionRule[]>("/commission-rules"),
                apiFetch<any[]>("/partners"),
                apiFetch<any[]>("/opportunity-types"),
            ]);
            setRules(Array.isArray(rulesData) ? rulesData : []);
            setPartners(Array.isArray(partnersData) ? partnersData : []);
            setOpportunityTypes(Array.isArray(typesData) ? typesData : []);
        } catch {
            setLoadError(true);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        fetchAll();
    }, [fetchAll]);

    const openCreate = () => {
        setEditing(null);
        setForm(emptyForm);
        setDialogOpen(true);
    };

    const openEdit = (rule: CommissionRule) => {
        setEditing(rule);
        setForm({
            name: rule.name,
            partnerId: rule.partnerId ?? "",
            opportunityTypeId: rule.opportunityTypeId ?? "",
            ruleType: rule.ruleType,
            value: rule.value,
            priority: rule.priority,
            isActive: rule.isActive,
            conditions: rule.conditions?.conditions ?? [],
            conditionLogic: (rule.conditions?.logic === "OR" ? "OR" : "AND") as "AND" | "OR",
        });
        setDialogOpen(true);
    };

    const handleSave = async () => {
        setSaving(true);
        try {
            const payload = {
                name: form.name,
                partnerId: form.partnerId || null,
                opportunityTypeId: form.opportunityTypeId || null,
                ruleType: form.ruleType,
                value: Number(form.value),
                priority: Number(form.priority),
                isActive: form.isActive,
                conditions: form.conditions.length > 0 ? { logic: form.conditionLogic, conditions: form.conditions } : {},
            };

            if (editing) {
                await apiFetch(`/commission-rules/${editing.id}`, { method: "PATCH", body: JSON.stringify(payload) });
                toast.success("Commission rule updated");
            } else {
                await apiFetch("/commission-rules", { method: "POST", body: JSON.stringify(payload) });
                toast.success("Commission rule created");
            }
            setDialogOpen(false);
            fetchAll();
        } catch (error: any) {
            toast.error(error.message || "Failed to save commission rule");
        } finally {
            setSaving(false);
        }
    };

    // Delete archives the rule (decision 31): Undo in the toast, restore from Archived for 30 days.
    const handleDelete = async (id: string) => {
        const rule = rules.find((item) => item.id === id);
        if (rule) await archive({ id, name: rule.name });
    };

    const partnerName = (partnerId: string | null) => partners.find((p) => p.userId === partnerId)?.legalBusinessName ?? partnerId;
    const typeName = (typeId: string | null) => opportunityTypes.find((t) => t.id === typeId)?.name ?? typeId;
    const stageOptions = opportunityTypes.flatMap((type) => (type.stages ?? []).map((stage: any) => ({ value: stage.id, label: `${type.name}: ${stage.name}` })));
    const conditionFields: ConditionFieldOption[] = [
        { key: "amount", label: "Opportunity amount", type: "number" },
        { key: "stageId", label: "Opportunity stage", type: "select", options: stageOptions },
        { key: "priority", label: "Opportunity priority", type: "select", options: ["LOW", "MEDIUM", "HIGH"] },
        { key: "opportunityTypeId", label: "Opportunity product", type: "select", options: opportunityTypes.map((type) => ({ value: type.id, label: type.name })) },
        { key: "ownerId", label: "Opportunity Owner / Partner", type: "select", options: partners.map((partner) => ({ value: partner.userId, label: partner.legalBusinessName })) },
        { key: "lead.source", label: "Lead source", type: "select", options: ["Partner", "Google Ads", "Website", "Referral", "Direct", "Portal", "FORM"] },
        { key: "lead.status", label: "Lead status", type: "select", options: statusOptions },
        { key: "lead.company", label: "Lead company", type: "text" },
        { key: "lead.score", label: "Lead score", type: "number" },
        { key: "createdAt", label: "Opportunity created date", type: "date" },
        { key: "expectedCloseDate", label: "Expected close date", type: "date" },
    ];

    if (!payoutsEnabled) {
        return (
            <div className="@container/finance min-w-0">
                <EmptyState title="Payouts aren't turned on" description="Ask Unnatify to turn them on for this workspace." />
            </div>
        );
    }

    if (loadError) return <><PageHeader title="Commission rules" /><ErrorState description="Commission Rules data could not be loaded." onRetry={fetchAll} /></>;
    if (loading) return <><PageHeader title="Commission rules" /><TableSkeleton rows={4} columns={3} /></>;
    return (
        <div className="@container/finance min-w-0">
            <PageHeader title="Commission rules" description="Rules are tried in priority order; the first one that matches sets the commission." primaryAction={<Button onClick={openCreate}><Plus className="size-4" />Add rule</Button>} />

            {loading ? (
                <TableSkeleton rows={4} columns={3} />
            ) : rules.length === 0 ? (
                <EmptyState
                    title="No commission rules yet"
                    description="Add a rule to start calculating partner commission."
                    action={
                        <Button variant="outline" onClick={openCreate}>
                            <Plus className="size-4" />
                            Add rule
                        </Button>
                    }
                />
            ) : (
                <Card className="gap-0 overflow-hidden py-0">
                    <Table data-phone-cards>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Rule</TableHead>
                                <TableHead className="text-right">Priority</TableHead>
                                <TableHead>Partner</TableHead>
                                <TableHead>Product</TableHead>
                                <TableHead>Conditions</TableHead>
                                <TableHead className="text-right">Commission</TableHead>
                                <TableHead>State</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {rules.map((rule) => (
                                <TableRow key={rule.id}>
                                    <TableCell className="w-full max-w-0 truncate font-medium" title={rule.name}>{rule.name}</TableCell>
                                    <TableCell className="text-right">{rule.priority}</TableCell>
                                    <TableCell className="max-w-48 truncate">{rule.partnerId ? partnerName(rule.partnerId) : <span className="text-muted-foreground">Any</span>}</TableCell>
                                    <TableCell className="max-w-48 truncate">{rule.opportunityTypeId ? typeName(rule.opportunityTypeId) : <span className="text-muted-foreground">Any</span>}</TableCell>
                                    <TableCell className="text-muted-foreground">{rule.conditions?.conditions?.length ? (rule.conditions.conditions.length === 1 ? "1 condition" : `${rule.conditions.conditions.length} conditions`) : "—"}</TableCell>
                                    <TableCell className="text-right font-medium">{rule.ruleType === "FLAT" ? formatMoney(rule.value) : `${rule.value}%`}</TableCell>
                                    <TableCell><StatusBadge tone={rule.isActive ? "success" : "neutral"} label={rule.isActive ? "Active" : "Inactive"} /></TableCell>
                                    <TableCell className="py-0.5">
                                        <div className="flex items-center justify-end gap-0.5">
                                            <IconButton label={`Edit ${rule.name}`} onClick={() => openEdit(rule)}><Pencil className="size-4" /></IconButton>
                                            <IconButton label={`Archive ${rule.name}`} onClick={() => handleDelete(rule.id)} className="text-muted-foreground"><Archive className="size-4" /></IconButton>
                                        </div>
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </Card>
            )}

            <StandardDialog
                open={dialogOpen}
                onClose={() => setDialogOpen(false)}
                title={editing ? "Edit commission rule" : "Add commission rule"}
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setDialogOpen(false)}>Cancel</Button>
                        <Button onClick={handleSave} disabled={saving || !form.name}>
                            {saving ? "Saving…" : "Save"}
                        </Button>
                    </>
                }
            >
                <div className="space-y-4">
                    <div className="space-y-2">
                        <Label htmlFor="commission-rules-field-1">Name</Label>
                        <Input id="commission-rules-field-1" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
                    </div>

                    <div className="grid gap-4 sm:grid-cols-2">
                        <div className="space-y-2">
                            <Label htmlFor="commission-rules-field-2">Partner (optional)</Label>
                            <Select
                                value={form.partnerId || "__any__"}
                                onValueChange={(v) => setForm((f) => ({ ...f, partnerId: v === "__any__" ? "" : v }))}
                            >
                                <SelectTrigger id="commission-rules-field-2" className="w-full">
                                    <SelectValue placeholder="Any partner" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="__any__">Any partner</SelectItem>
                                    {partners.map((p) => (
                                        <SelectItem key={p.userId} value={p.userId}>{p.legalBusinessName}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="commission-rules-field-3">Product (optional)</Label>
                            <Select
                                value={form.opportunityTypeId || "__any__"}
                                onValueChange={(v) => setForm((f) => ({ ...f, opportunityTypeId: v === "__any__" ? "" : v }))}
                            >
                                <SelectTrigger id="commission-rules-field-3" className="w-full">
                                    <SelectValue placeholder="Any product" />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="__any__">Any product</SelectItem>
                                    {opportunityTypes.map((t) => (
                                        <SelectItem key={t.id} value={t.id}>{t.name}</SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                    </div>

                    <div className="grid gap-4 @min-[850px]/finance:grid-cols-3">
                        <div className="space-y-2">
                            <Label htmlFor="commission-rules-field-4">Type</Label>
                            <Select
                                value={form.ruleType}
                                onValueChange={(v) => setForm((f) => ({ ...f, ruleType: v as "FLAT" | "PERCENTAGE" }))}
                            >
                                <SelectTrigger id="commission-rules-field-4" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="PERCENTAGE">Percentage</SelectItem>
                                    <SelectItem value="FLAT">Flat amount</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="commission-rules-field-5">{form.ruleType === "PERCENTAGE" ? "Percentage (%)" : `Flat amount (${currencySymbol()})`}</Label>
                            <Input id="commission-rules-field-5"
                                type="number"
                                value={form.value}
                                onChange={(e) => setForm((f) => ({ ...f, value: Number(e.target.value) }))}
                            />
                        </div>
                        <div className="space-y-2">
                            <Label htmlFor="commission-rules-field-6">Priority</Label>
                            <Input id="commission-rules-field-6"
                                type="number"
                                value={form.priority}
                                onChange={(e) => setForm((f) => ({ ...f, priority: Number(e.target.value) }))}
                            />
                            <p className="text-xs text-muted-foreground">Higher tried first</p>
                        </div>
                    </div>

                    <ConditionBuilder
                        title="Eligibility conditions"
                        description="The commission is recorded only for opportunities that match these conditions."
                        fields={conditionFields}
                        conditions={form.conditions}
                        logic={form.conditionLogic}
                        onLogicChange={(conditionLogic) => setForm((f) => ({ ...f, conditionLogic }))}
                        onChange={(conditions) => setForm((f) => ({ ...f, conditions }))}
                    />

                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <Switch
                            checked={form.isActive}
                            onCheckedChange={(checked) => setForm((f) => ({ ...f, isActive: checked }))}
                            id="commission-rule-active"
                        />
                        <Label htmlFor="commission-rule-active">Active</Label>
                    </div>
                </div>
            </StandardDialog>
            <div className="mt-4">
                <ArchivedItemsSection kind="commission-rule" basePath="/commission-rules" noun="commission rule" title="Archived rules" refreshToken={archiveToken} onChange={() => fetchAll()} />
            </div>
        </div>
    );
}
