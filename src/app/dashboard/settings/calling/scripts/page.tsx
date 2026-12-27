"use client";
import { ModuleGate } from "@/components/common/module-gate";

import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Plus, Pencil, Trash2, History } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { IconButton } from "@/components/ui/icon-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/common/empty-state";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ConditionBuilder, type ConditionFieldOption, type CrmCondition } from "@/components/common/condition-builder";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { useConfirmDelete } from "@/components/common/used-by-note";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { withoutModelScoreFields } from "@/lib/display/score";

type ObjectionEntry = { objection: string; response: string };

type CallScript = {
    id: string;
    name: string;
    matchConditions: { conditions: CrmCondition[]; conditionLogic: "AND" | "OR" };
    content: string;
    objectionHandling: ObjectionEntry[];
    complianceLines: string[];
    isActive: boolean;
    order: number;
    version: number;
    updatedAt: string;
};

type ScriptVersion = { id: string; version: number; name: string; content: string; createdBy: string | null; createdAt: string };

// "Course" has no dedicated entity in this data model (confirmed by audit) -- reinterpreted
// as opportunityTypeId, the closest real matchable dimension, and labeled honestly here
// rather than pretending a Course concept exists.
const CONDITION_FIELDS: ConditionFieldOption[] = [
    { key: "source", label: "Lead source", type: "text" },
    { key: "opportunityTypeId", label: "Opportunity type (course)", type: "text" },
    { key: "stageId", label: "Opportunity stage ID", type: "text" },
    { key: "predictiveScore.scoreBand", label: "Score band", type: "select", options: ["HOT", "WARM", "COLD", "RISK"] },
];

function emptyScript(): Partial<CallScript> {
    return {
        name: "",
        matchConditions: { conditions: [], conditionLogic: "AND" },
        content: "",
        objectionHandling: [],
        complianceLines: [],
        isActive: true,
    };
}

function CallScriptsSettingsPageContent() {
    const confirmDelete = useConfirmDelete();
    const [scripts, setScripts] = useState<CallScript[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [dialog, setDialog] = useState<{ open: boolean; script: Partial<CallScript> | null }>({ open: false, script: null });
    const [historyFor, setHistoryFor] = useState<CallScript | null>(null);
    const [versions, setVersions] = useState<ScriptVersion[]>([]);

    const load = () => {
        setLoading(true);
        setLoadError(null);
        apiFetch<CallScript[]>("/call-scripts")
            .then((data) => setScripts(Array.isArray(data) ? data : []))
            .catch(() => setLoadError("Failed to load call scripts."))
            .finally(() => setLoading(false));
    };

    useEffect(load, []);

    const remove = async (script: CallScript) => {
        if (!(await confirmDelete("callScript", script.id, { title: `Delete ${script.name}?`, confirmLabel: "Delete script", destructive: true }))) return;
        try {
            await apiFetch(`/call-scripts/${script.id}`, { method: "DELETE" });
            setScripts((current) => current.filter((s) => s.id !== script.id));
            toast.success("Call script deleted");
        } catch (error: any) {
            toast.error(error?.message || "Failed to delete call script");
        }
    };

    const openHistory = async (script: CallScript) => {
        setHistoryFor(script);
        try {
            const data = await apiFetch<ScriptVersion[]>(`/call-scripts/${script.id}/versions`);
            setVersions(Array.isArray(data) ? data : []);
        } catch {
            setVersions([]);
        }
    };

    return (
        <div className="min-w-0">
            <PageHeader title="Call scripts" description="What agents say on a call, how to answer objections, and lines they must read out." actions={
                <Button onClick={() => setDialog({ open: true, script: emptyScript() })}>
                    <Plus className="size-4" />
                    Add script
                </Button>
            } />

            {loading ? (
                <p className="text-sm text-muted-foreground">Loading…</p>
            ) : loadError ? (
                <ErrorState description={loadError} onRetry={load} />
            ) : scripts.length === 0 ? (
                <div className="rounded-lg border bg-card">
                    <EmptyState variant="inline" title="No call scripts yet" description="A script tells the agent what to say on a call." action={<Button size="sm" variant="outline" onClick={() => setDialog({ open: true, script: emptyScript() })}><Plus className="size-4" />Add script</Button>} />
                </div>
            ) : (
                <div className="overflow-hidden rounded-lg border bg-card">
                    <Table exportName="Call scripts">
                        <TableHeader>
                            <TableRow>
                                <TableHead>Script</TableHead>
                                <TableHead>Used when</TableHead>
                                <TableHead>Version</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead className="w-0"><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {scripts.map((script) => {
                                const conditions = script.matchConditions?.conditions?.length ?? 0;
                                return (
                                    <TableRow key={script.id}>
                                        <TableCell className="max-w-0 w-full truncate font-medium">{script.name}</TableCell>
                                        <TableCell>{conditions === 0 ? "Every call (fallback)" : `${conditions} condition${conditions === 1 ? "" : "s"} match`}</TableCell>
                                        <TableCell>v{script.version}</TableCell>
                                        <TableCell><Badge tone={script.isActive ? "success" : "neutral"}>{script.isActive ? "Active" : "Inactive"}</Badge></TableCell>
                                        <TableCell>
                                            <div className="flex items-center justify-end gap-1">
                                                <IconButton label={`Version history of ${script.name}`} onClick={() => openHistory(script)}><History className="size-4" /></IconButton>
                                                <IconButton label={`Edit ${script.name}`} onClick={() => setDialog({ open: true, script })}><Pencil className="size-4" /></IconButton>
                                                <IconButton label={`Delete ${script.name}`} onClick={() => remove(script)}><Trash2 className="size-4" /></IconButton>
                                            </div>
                                        </TableCell>
                                    </TableRow>
                                );
                            })}
                        </TableBody>
                    </Table>
                </div>
            )}

            {dialog.open && dialog.script && (
                <ScriptDialog
                    script={dialog.script}
                    onClose={() => setDialog({ open: false, script: null })}
                    onSaved={(saved) => {
                        setScripts((current) => {
                            const exists = current.some((s) => s.id === saved.id);
                            return exists ? current.map((s) => (s.id === saved.id ? saved : s)) : [...current, saved];
                        });
                        setDialog({ open: false, script: null });
                    }}
                />
            )}

            {historyFor && (
                <StandardDialog open onClose={() => setHistoryFor(null)} title={`Version history: ${historyFor.name}`} maxWidth="md">
                    <div className="space-y-3">
                        {versions.length === 0 ? (
                            <p className="text-sm text-muted-foreground">No earlier versions yet.</p>
                        ) : (
                            versions.map((version) => (
                                <div key={version.id} className="rounded-md border p-3">
                                    <div className="flex flex-wrap items-center justify-between">
                                        <Badge variant="outline">v{version.version}</Badge>
                                        <span className="text-xs text-muted-foreground">{formatWorkspaceDateTime(version.createdAt)}</span>
                                    </div>
                                    <p className="mt-1 text-sm font-medium">{version.name}</p>
                                    <p className="mt-1 whitespace-pre-wrap text-xs text-muted-foreground">{version.content}</p>
                                </div>
                            ))
                        )}
                    </div>
                </StandardDialog>
            )}
        </div>
    );
}

function ScriptDialog({
    script,
    onClose,
    onSaved,
}: {
    script: Partial<CallScript>;
    onClose: () => void;
    onSaved: (script: CallScript) => void;
}) {
    const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    const [name, setName] = useState(script.name ?? "");
    const [content, setContent] = useState(script.content ?? "");
    const [isActive, setIsActive] = useState(script.isActive ?? true);
    const [conditions, setConditions] = useState<CrmCondition[]>(script.matchConditions?.conditions ?? []);
    const [logic, setLogic] = useState<"AND" | "OR">(script.matchConditions?.conditionLogic ?? "AND");
    const [objectionHandling, setObjectionHandling] = useState<ObjectionEntry[]>(script.objectionHandling ?? []);
    const [complianceLines, setComplianceLines] = useState<string[]>(script.complianceLines ?? []);
    const [saving, setSaving] = useState(false);

    const addObjection = () => setObjectionHandling((current) => [...current, { objection: "", response: "" }]);
    const updateObjection = (index: number, patch: Partial<ObjectionEntry>) =>
        setObjectionHandling((current) => current.map((entry, i) => (i === index ? { ...entry, ...patch } : entry)));
    const removeObjection = (index: number) => setObjectionHandling((current) => current.filter((_, i) => i !== index));

    const addComplianceLine = () => setComplianceLines((current) => [...current, ""]);
    const updateComplianceLine = (index: number, value: string) =>
        setComplianceLines((current) => current.map((line, i) => (i === index ? value : line)));
    const removeComplianceLine = (index: number) => setComplianceLines((current) => current.filter((_, i) => i !== index));

    const save = async () => {
        if (!name.trim()) {
            toast.error("Name is required");
            return;
        }
        setSaving(true);
        try {
            const payload = {
                name,
                content,
                isActive,
                matchConditions: { conditions, conditionLogic: logic },
                objectionHandling: objectionHandling.filter((entry) => entry.objection.trim() || entry.response.trim()),
                complianceLines: complianceLines.filter((line) => line.trim()),
            };
            const saved = script.id
                ? await apiFetch<CallScript>(`/call-scripts/${script.id}`, { method: "PATCH", body: JSON.stringify(payload) })
                : await apiFetch<CallScript>("/call-scripts", { method: "POST", body: JSON.stringify(payload) });
            onSaved(saved);
            toast.success(script.id ? "Call script updated" : "Call script created");
        } catch (error: any) {
            toast.error(error?.message || "Failed to save call script");
        } finally {
            setSaving(false);
        }
    };

    return (
        <StandardDialog
            open
            onClose={onClose}
            title={script.id ? "Edit call script" : "Add call script"}
            maxWidth="md"
            actions={
                <>
                    <Button variant="outline" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button disabled={saving} onClick={save}>
                        {saving ? "Saving…" : "Save"}
                    </Button>
                </>
            }
        >
            <div className="space-y-3">
                <div className="space-y-1.5">
                    <Label htmlFor="call-script-name">Name</Label>
                    <Input id="call-script-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. MBA admissions follow-up" />
                </div>

                <ConditionBuilder
                    title="Match conditions"
                    description="Leave empty for a catch-all fallback script. A script matching more conditions wins over a more generic one."
                    fields={withoutModelScoreFields(CONDITION_FIELDS, modelScoringOn)}
                    conditions={conditions}
                    logic={logic}
                    onLogicChange={setLogic}
                    onChange={setConditions}
                />

                <div className="space-y-1.5">
                    <Label htmlFor="call-script-content">Script content</Label>
                    <Textarea id="call-script-content" rows={6} value={content} onChange={(e) => setContent(e.target.value)} placeholder="What the agent should say…" />
                </div>

                <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between">
                        <Label>Objection handling</Label>
                        <Button size="sm" variant="outline" onClick={addObjection}>
                            <Plus className="size-3.5" />
                            Add objection
                        </Button>
                    </div>
                    {objectionHandling.length === 0 ? <p className="text-xs text-muted-foreground">None yet. Add what a caller may object to and how to answer.</p> : null}
                    {objectionHandling.map((entry, index) => (
                        <div key={index} className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                            <Input aria-label="Objection" placeholder="Objection" value={entry.objection} onChange={(e) => updateObjection(index, { objection: e.target.value })} />
                            <div className="flex gap-1">
                                <Input aria-label="Response" placeholder="Response" value={entry.response} onChange={(e) => updateObjection(index, { response: e.target.value })} />
                                <Button aria-label="Remove objection" variant="ghost" size="icon" onClick={() => removeObjection(index)}>
                                    <Trash2 className="size-3.5" />
                                </Button>
                            </div>
                        </div>
                    ))}
                </div>

                <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between">
                        <Label>Required compliance lines</Label>
                        <Button size="sm" variant="outline" onClick={addComplianceLine}>
                            <Plus className="size-3.5" />
                            Add line
                        </Button>
                    </div>
                    {complianceLines.length === 0 ? <p className="text-xs text-muted-foreground">None yet. Add a line the agent must read out, such as a recording notice.</p> : null}
                    {complianceLines.map((line, index) => (
                        <div key={index} className="flex gap-1">
                            <Input aria-label="Compliance line" value={line} onChange={(e) => updateComplianceLine(index, e.target.value)} placeholder="e.g. This call may be recorded for quality purposes." />
                            <Button aria-label="Remove compliance line" variant="ghost" size="icon" onClick={() => removeComplianceLine(index)}>
                                <Trash2 className="size-3.5" />
                            </Button>
                        </div>
                    ))}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    <Switch id="call-script-active" checked={isActive} onCheckedChange={setIsActive} />
                    <Label htmlFor="call-script-active">Active</Label>
                </div>
            </div>
        </StandardDialog>
    );
}

export default function CallScriptsSettingsPage() {
    return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><CallScriptsSettingsPageContent /></ModuleGate>;
}
