"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_NARROW } from "@/components/layout/page-width";
import { EmptyState } from "@/components/common/empty-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { TableSkeleton } from "@/components/common/skeletons";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDate } from "@/lib/date-format";
import { ErrorState } from "@/components/common/error-state";
import { useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { humanizeEnum } from "@/lib/display/status";
import { UnsavedGuard } from "../../components/unsaved-guard";

type SensitiveFieldRule = { id: string; moduleName: string; fieldKey: string; createdAt: string };
const MODULES = ["LEADS", "OPPORTUNITIES", "APPLICATIONS", "ACTIVITIES", "TASKS", "PARTNERS", "PAYOUTS", "REPORTS", "FORMS", "USERS"];

// Settings › Security & compliance › Export rules (UI/UX plan §5.17): an export that includes one
// of these fields waits for an admin to approve it. These rules were on the Exports page, which
// everyone can open.
export default function ExportRulesPage() {
    const confirm = useConfirm();
    const [rules, setRules] = useState<SensitiveFieldRule[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [moduleName, setModuleName] = useState(MODULES[0]);
    const [fieldKey, setFieldKey] = useState("");
    const [error, setError] = useState("");
    const [adding, setAdding] = useState(false);
    const [addOpen, setAddOpen] = useState(false);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            const data = await apiFetch<SensitiveFieldRule[]>("/exports/sensitive-fields");
            setRules(Array.isArray(data) ? data : []);
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { load(); }, [load]);

    const add = async (event: React.FormEvent) => {
        event.preventDefault();
        const key = fieldKey.trim();
        if (!key) { setError("Enter the field's key, for example ssn or dateOfBirth."); return; }
        setError("");
        setAdding(true);
        try {
            await apiFetch("/exports/sensitive-fields", { method: "POST", body: JSON.stringify({ moduleName, fieldKey: key }) });
            setFieldKey("");
            setAddOpen(false);
            toast.success(`${humanizeEnum(moduleName)} › ${key} now needs approval to export`);
            load();
        } catch (caught: any) {
            setError(caught?.message || "The rule couldn't be added.");
        } finally {
            setAdding(false);
        }
    };

    const remove = async (rule: SensitiveFieldRule) => {
        const ok = await confirm({ title: `Remove the rule for ${humanizeEnum(rule.moduleName)} › ${rule.fieldKey}?`, description: "Exports that include this field will run without approval, unless another rule applies.", confirmLabel: "Remove rule", destructive: true });
        if (!ok) return;
        try {
            await apiFetch(`/exports/sensitive-fields/${rule.id}`, { method: "DELETE" });
            setRules((current) => (current ?? []).filter((item) => item.id !== rule.id));
            toast.success("Rule removed");
        } catch (caught: any) {
            toast.error(caught?.message || "The rule couldn't be removed");
        }
    };

    const openAdd = () => { setModuleName(MODULES[0]); setFieldKey(""); setError(""); setAddOpen(true); };

    return (
        <div className={PAGE_NARROW}>
            <PageHeader
                title="Export rules"
                description="Fields that make an export wait for an admin's approval."
                primaryAction={<Button onClick={openAdd}><Plus className="size-4" />Add field</Button>}
            />
            {failed ? <ErrorState variant="inline" description="The rules couldn't be loaded." onRetry={load} /> : rules === null ? (
                <TableSkeleton rows={3} columns={3} hasToolbar={false} />
            ) : rules.length === 0 ? (
                <EmptyState title="No fields need approval yet" description="Add a field, such as phone or date of birth, and exports that include it wait for an admin." action={<Button variant="outline" onClick={openAdd}><Plus className="size-4" />Add field</Button>} />
            ) : (
                <div className="overflow-hidden rounded-xl border bg-card">
                    <Table data-phone-cards>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Data</TableHead>
                                <TableHead>Field key</TableHead>
                                <TableHead>Added</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {rules.map((rule) => (
                                <TableRow key={rule.id}>
                                    <TableCell className="font-medium">{humanizeEnum(rule.moduleName)}</TableCell>
                                    <TableCell data-label="Field key"><code className="font-mono">{rule.fieldKey}</code></TableCell>
                                    <TableCell data-label="Added" className="text-muted-foreground">{formatWorkspaceDate(rule.createdAt)}</TableCell>
                                    <TableCell className="text-right"><Button variant="ghost" size="icon-sm" className="text-destructive hover:bg-destructive/10 hover:text-destructive" aria-label={`Remove the rule for ${rule.fieldKey}`} onClick={() => remove(rule)}><Trash2 className="size-4" /></Button></TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </div>
            )}
            <p className="mt-3 text-sm text-muted-foreground">
                A rule on leads or opportunities applies to every export of that data, because those exports always hold every field. A rule on reports or forms applies to every report or form export. Approve or reject waiting exports in <HoverLink href="/dashboard/approvals" className="text-primary hover:underline">My work › Approvals</HoverLink>.
            </p>

            <StandardDialog
                open={addOpen}
                onClose={() => { if (!adding) setAddOpen(false); }}
                title="Add a field that needs approval"
                maxWidth="xs"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setAddOpen(false)} disabled={adding}>Cancel</Button>
                        <Button type="submit" form="export-rule-form" isLoading={adding}>Add field</Button>
                    </>
                }
            >
                <form id="export-rule-form" onSubmit={add} className="space-y-3" noValidate>
                    <UnsavedGuard dirty={!!fieldKey.trim()} pending={adding} />
                    <div className="space-y-1">
                        <Label htmlFor="rule-module">Data</Label>
                        <Select value={moduleName} onValueChange={setModuleName}>
                            <SelectTrigger id="rule-module" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>{MODULES.map((value) => <SelectItem key={value} value={value}>{humanizeEnum(value)}</SelectItem>)}</SelectContent>
                        </Select>
                    </div>
                    <div className="space-y-1">
                        <Label htmlFor="rule-field">Field key</Label>
                        <Input id="rule-field" className="font-mono" value={fieldKey} onChange={(event) => setFieldKey(event.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? "rule-field-error rule-field-help" : "rule-field-help"} />
                        {error ? <p id="rule-field-error" role="alert" className="text-xs text-destructive">{error}</p> : null}
                        <p id="rule-field-help" className="text-xs text-muted-foreground">The key as it shows in the field editor or the API, for example email, phone or dateOfBirth. Upper and lower case don&apos;t matter.</p>
                    </div>
                </form>
            </StandardDialog>
        </div>
    );
}
