"use client";

import { useEffect, useState } from "react";
import { Pencil, Plus } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { DUPLICATE_FIELD_LABELS, DUPLICATE_FIELDS, duplicateRuleInput, type DuplicateRule } from "@/lib/duplicate-rules";
import { PanelHeader } from "@/components/layout/panel-header";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { IconButton } from "@/components/ui/icon-button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useRetainedEditorDraft } from "@/providers/editor-draft-provider";

const message = (error: unknown) => error && typeof error === "object" && "originalMessage" in error && typeof error.originalMessage === "string" ? error.originalMessage : error instanceof Error ? error.message : "Unable to manage rules";
const empty = { entity: "Lead" as const, name: "", fields: [] as string[], action: "BLOCK" as const, enabled: true };

// Settings › Duplicates › Rules: a table of the rules; a rule is added and edited in a window
// (settings standard, 24 Dec 2026). The unsaved rule is kept while moving around the app, as before.
export function DuplicateRulesPanel({ embedded }: { embedded?: boolean }) {
    const confirm = useConfirm();
    const [rules, setRules] = useState<DuplicateRule[] | null>(null);
    const [error, setError] = useState("");
    const { draft, update, current } = useRetainedEditorDraft("settings:duplicate-rules");
    // A rule left half-written (the draft outlives this page) opens again.
    const [open, setOpen] = useState(() => current().dirty);
    const form = (draft.values?.form ?? empty) as typeof empty & Partial<DuplicateRule>;

    const load = async () => {
        setError("");
        try { setRules(await apiFetch("/settings/duplicate-rules")); } catch (e) { setError(message(e)); }
    };
    useEffect(() => { void load(); }, []);

    const change = (patch: Record<string, unknown>) => update({ values: { form: { ...form, ...patch } }, dirty: true, error: "" });
    const edit = (rule: unknown) => {
        if (current().pending) return;
        update({ values: { form: rule }, dirty: false, error: "" });
        setOpen(true);
    };
    const close = async () => {
        if (current().pending) return;
        if (current().dirty && !(await confirm({ title: "Discard your changes to this rule?", description: "You have unsaved changes to the rule you're editing.", confirmLabel: "Discard changes", cancelLabel: "Keep editing", destructive: true }))) return;
        update({ values: { form: empty }, dirty: false, error: "" });
        setOpen(false);
    };
    const save = async () => {
        if (current().pending) return;
        const parsed = duplicateRuleInput.safeParse(form);
        if (!parsed.success) { update({ error: parsed.error.issues[0].message }); return; }
        update({ pending: true, error: "" });
        try {
            await apiFetch("/settings/duplicate-rules", { method: "POST", body: JSON.stringify(parsed.data) });
            update({ values: { form: empty }, dirty: false, pending: false });
            setOpen(false);
            toast.success("Rule saved", { description: "It applies to new records and to changes of the matching fields." });
            await load();
        } catch (e) {
            update({ pending: false, error: message(e) });
        }
    };

    const addButton = <Button disabled={draft.pending} onClick={() => edit(empty)}><Plus className="size-4" />Add rule</Button>;
    return (
        <div className="min-w-0">
            <PanelHeader embedded={embedded} title="Duplicate rules" description="A record is a duplicate when every field of a rule matches. Empty values are skipped." actions={rules ? addButton : undefined} />
            {error ? <ErrorState description={error} onRetry={load} />
                : !rules ? <Skeleton className="h-32 w-full" aria-label="Loading rules" />
                    : !rules.length ? <EmptyState title="No rules yet" description="Start with an email or a phone rule for leads." action={addButton} />
                        : (
                            <Card className="gap-0 overflow-hidden py-0">
                                <Table data-phone-cards>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Rule</TableHead>
                                            <TableHead>For</TableHead>
                                            <TableHead>Fields that must match</TableHead>
                                            <TableHead>When it matches</TableHead>
                                            <TableHead>State</TableHead>
                                            <TableHead className="w-10"><span className="sr-only">Actions</span></TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {rules.map((rule) => (
                                            <TableRow key={rule.id}>
                                                <TableCell className="max-w-72 truncate font-medium">{rule.name}</TableCell>
                                                <TableCell>{rule.entity === "Lead" ? "Leads" : "Opportunities"}</TableCell>
                                                <TableCell className="whitespace-normal">{rule.fields.map((field) => DUPLICATE_FIELD_LABELS[field] ?? field).join(" + ")}</TableCell>
                                                <TableCell>{rule.action === "BLOCK" ? "Block saving" : "Warn, allow saving"}</TableCell>
                                                <TableCell><StatusBadge tone={rule.enabled ? "success" : "neutral"} label={rule.enabled ? "On" : "Off"} /></TableCell>
                                                <TableCell className="text-right"><IconButton label={`Edit ${rule.name}`} disabled={draft.pending} onClick={() => edit(rule)}><Pencil className="size-4" /></IconButton></TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </Card>
                        )}

            <StandardDialog
                open={open}
                onClose={() => void close()}
                title={form.id ? "Edit rule" : "Add rule"}
                maxWidth="xs"
                actions={<>
                    <Button variant="outline" disabled={draft.pending} onClick={() => void close()}>Cancel</Button>
                    <Button type="submit" form="duplicate-rule-form" isLoading={draft.pending}>Save rule</Button>
                </>}
            >
                <form id="duplicate-rule-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
                    <fieldset disabled={draft.pending} className="min-w-0 space-y-3">
                        <div className="space-y-1.5">
                            <Label htmlFor="duplicate-rule-name">Rule name</Label>
                            <Input id="duplicate-rule-name" value={form.name} maxLength={100} onChange={(event) => change({ name: event.target.value })} required autoFocus />
                        </div>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1.5">
                                <Label htmlFor="duplicate-rule-module">Module</Label>
                                <Select value={form.entity} onValueChange={(value) => change({ entity: value, fields: [] })}>
                                    <SelectTrigger id="duplicate-rule-module" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent><SelectItem value="Lead">Lead</SelectItem><SelectItem value="Opportunity">Opportunity</SelectItem></SelectContent>
                                </Select>
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="duplicate-rule-action">When a duplicate matches</Label>
                                <Select value={form.action} onValueChange={(value) => change({ action: value })}>
                                    <SelectTrigger id="duplicate-rule-action" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent><SelectItem value="BLOCK">Block saving</SelectItem><SelectItem value="WARN">Warn and allow saving</SelectItem></SelectContent>
                                </Select>
                            </div>
                        </div>
                        <fieldset className="space-y-1.5">
                            <legend className="mb-1.5 text-sm font-medium">Matching fields (choose up to five)</legend>
                            <div className="flex flex-wrap gap-x-4 gap-y-2">
                                {DUPLICATE_FIELDS[form.entity].map((field) => (
                                    <label key={field} className="flex items-center gap-2 text-sm">
                                        <Checkbox checked={form.fields.includes(field)} onCheckedChange={(checked) => change({ fields: checked === true ? [...form.fields, field] : form.fields.filter((item) => item !== field) })} />
                                        {DUPLICATE_FIELD_LABELS[field] ?? field}
                                    </label>
                                ))}
                            </div>
                        </fieldset>
                        <label className="flex items-center gap-2 text-sm">
                            <Switch checked={form.enabled} onCheckedChange={(checked) => change({ enabled: checked })} />
                            Rule is on
                        </label>
                        <p className="text-xs text-muted-foreground">Text ignores capitals and spaces around it; phone numbers ignore punctuation and keep the country code. Custom fields and near matches aren&apos;t supported. Duplicates that already exist stay as they are.</p>
                        {draft.error ? <p role="alert" className="break-words text-sm text-destructive">{draft.error}</p> : null}
                    </fieldset>
                </form>
            </StandardDialog>
        </div>
    );
}
