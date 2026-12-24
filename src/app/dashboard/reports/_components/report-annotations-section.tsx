"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, getDisplaySettings } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Card } from "@/components/ui/card";
import { IconButton } from "@/components/ui/icon-button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PageHeader } from "@/components/layout/page-header";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { SelectItem } from "@/components/ui/select";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { humanizeEnum } from "@/lib/display/status";
import { Plus, StickyNote, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { useModuleAccess } from "@/hooks/use-module-access";


const ANNOTATION_CATEGORIES = [
    { value: "CAMPAIGN", label: "Campaign" },
    { value: "EVENT", label: "Event" },
    { value: "OUTAGE", label: "Outage" },
    { value: "POLICY_CHANGE", label: "Policy change" },
    { value: "INTAKE_DEADLINE", label: "Intake deadline" },
    { value: "FEE_DEADLINE", label: "Fee deadline" },
    { value: "LAUNCH", label: "Launch" },
    { value: "OTHER", label: "Other" },
];


// Notes at a date (campaigns, deadlines, outages) that explain a change in a chart. With `title` it is
// the whole page: the heading with "Add note" in it, then the notes as a table.
export function ReportAnnotationsSection({ title, intro }: { title?: string; intro?: string } = {}) {
    const [annotations, setAnnotations] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState(false);
    const [saving, setSaving] = useState(false);
    const [adding, setAdding] = useState(false);
    const confirmDialog = useConfirm();
    const can = useModuleAccess();
    const [label, setLabel] = useState("");
    const [description, setDescription] = useState("");
    const [category, setCategory] = useState("LAUNCH");
    const [occurredAt, setOccurredAt] = useState(() => new Intl.DateTimeFormat("en-CA", { timeZone: getDisplaySettings().timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()));

    const fetchAnnotations = async () => {
        setLoading(true);
        setLoadError(false);
        try {
            const data = await apiFetch<any[]>("/reports/annotations");
            setAnnotations(Array.isArray(data) ? data : []);
        } catch {
            setLoadError(true);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        fetchAnnotations();
    }, []);

    const createAnnotation = async () => {
        setSaving(true);
        try {
            await apiFetch("/reports/annotations", {
                method: "POST",
                body: JSON.stringify({ label: label.trim(), description: description.trim() || null, category, occurredAt }),
            });
            toast.success("Note added");
            setAdding(false);
            setLabel("");
            setDescription("");
            await fetchAnnotations();
        } catch (error: any) {
            toast.error(error.message || "The note couldn't be added");
        } finally {
            setSaving(false);
        }
    };

    const deleteAnnotation = async (annotation: { id: string; label: string }) => {
        if (!(await confirmDialog({ title: `Delete "${annotation.label}"?`, description: "It disappears from the charts. This can't be undone.", confirmLabel: "Delete note", destructive: true }))) return;
        try {
            await apiFetch(`/reports/annotations/${annotation.id}`, { method: "DELETE" });
            setAnnotations((current) => current.filter((item) => item.id !== annotation.id));
            toast.success("Note deleted");
        } catch (error: any) {
            toast.error(error.message || "The note couldn't be deleted");
        }
    };

    const addButton = can("reports", "write") ? <Button onClick={() => setAdding(true)}><Plus className="size-4" />Add note</Button> : null;
    return (
        <div className="min-w-0">
            {title ? <PageHeader title={title} description={intro} primaryAction={addButton} /> : addButton ? <div className="mb-3 flex justify-end">{addButton}</div> : null}
            {loading ? <Skeleton className="h-32 w-full rounded-xl" />
                : loadError ? <ErrorState description="Notes could not be loaded." onRetry={fetchAnnotations} />
                    : annotations.length === 0 ? <EmptyState icon={<StickyNote />} title="No notes yet" description="Mark a campaign, a deadline or an outage, so a change in a chart is easy to explain." action={addButton} />
                        : (
                            <Card className="gap-0 overflow-hidden py-0">
                                <Table data-phone-cards>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>What happened</TableHead>
                                            <TableHead>Date</TableHead>
                                            <TableHead>Kind</TableHead>
                                            <TableHead>Details</TableHead>
                                            <TableHead className="w-10"><span className="sr-only">Actions</span></TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {annotations.map((annotation) => (
                                            <TableRow key={annotation.id}>
                                                <TableCell className="max-w-72 truncate font-medium">{annotation.label}</TableCell>
                                                <TableCell>{formatWorkspaceDate(annotation.occurredAt)}</TableCell>
                                                <TableCell><Badge tone="neutral">{ANNOTATION_CATEGORIES.find((option) => option.value === annotation.category)?.label ?? humanizeEnum(annotation.category)}</Badge></TableCell>
                                                <TableCell className="w-full max-w-0 truncate text-muted-foreground" title={annotation.description || undefined}>{annotation.description || "—"}</TableCell>
                                                <TableCell className="py-0.5 text-right">{can("reports", "full") ? <IconButton label={`Delete ${annotation.label}`} onClick={() => deleteAnnotation(annotation)} className="text-muted-foreground hover:text-destructive"><Trash2 className="size-4" /></IconButton> : null}</TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            </Card>
                        )}
            <StandardDialog open={adding} onClose={() => setAdding(false)} title="Add note" maxWidth="xs" actions={<>
                <Button variant="ghost" onClick={() => setAdding(false)}>Cancel</Button>
                <Button onClick={createAnnotation} disabled={saving || !label.trim() || !occurredAt}>{saving ? "Adding…" : "Add note"}</Button>
            </>}>
                <UnsavedGuard dirty={!!(label.trim() || description.trim())} pending={saving} />
                <div className="grid gap-4 py-1 sm:grid-cols-2">
                    <div className="space-y-1.5 sm:col-span-2"><Label htmlFor="note-label">What happened<span aria-hidden className="text-destructive"> *</span></Label><Input id="note-label" value={label} onChange={(event) => setLabel(event.target.value)} placeholder="Autumn intake opened" aria-required /></div>
                    <SelectField id="note-category" label="Kind" value={category} onValueChange={setCategory}>{ANNOTATION_CATEGORIES.map((option) => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}</SelectField>
                    <div className="space-y-1.5"><Label htmlFor="note-date">Date</Label><Input id="note-date" type="date" value={occurredAt} onChange={(event) => setOccurredAt(event.target.value)} /></div>
                    <div className="space-y-1.5 sm:col-span-2"><Label htmlFor="note-description">Details (optional)</Label><Input id="note-description" value={description} onChange={(event) => setDescription(event.target.value)} /></div>
                </div>
            </StandardDialog>
        </div>
    );
}
