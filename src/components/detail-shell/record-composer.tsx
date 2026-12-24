"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { NotebookPen } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { mentionNotice, mentionsIn, MentionTextarea } from "@/components/common/mention-textarea";
import { StandardDialog } from "@/components/common/standard-dialog";
import { CreateTaskDialog } from "@/components/tasks/create-task-dialog";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { useRetainedEditorDraft } from "@/providers/editor-draft-provider";
import { useShortcutLabel } from "@/lib/keyboard-shortcuts";

export type ComposerMode = "note" | "task";

// Add a note or a task to a lead or opportunity, in a dialog (it used to be a form inline above the
// activity history).
export function RecordAddDialog({ entityType, entityId, recordName, leadId, mode, onClose, onCreated }: {
    entityType: "lead" | "opportunity";
    entityId: string;
    recordName: string;
    // An opportunity's lead, so its task shows there too.
    leadId?: string | null;
    // null = closed.
    mode: ComposerMode | null;
    onClose: () => void;
    onCreated: (kind: ComposerMode) => void;
}) {
    return (
        <>
            <AddNoteDialog open={mode === "note"} entityType={entityType} entityId={entityId} onClose={onClose} onCreated={() => onCreated("note")} />
            <CreateTaskDialog
                open={mode === "task"}
                onClose={onClose}
                onCreated={() => onCreated("task")}
                recordName={recordName}
                leadId={entityType === "lead" ? entityId : leadId}
                opportunityId={entityType === "opportunity" ? entityId : null}
            />
        </>
    );
}

function AddNoteDialog({ open, entityType, entityId, onClose, onCreated }: { open: boolean; entityType: "lead" | "opportunity"; entityId: string; onClose: () => void; onCreated: () => void }) {
    // Kept for this record until it's saved or discarded, so leaving the page (browser Back) doesn't lose it.
    const { draft, update } = useRetainedEditorDraft(`note:new:${entityType}:${entityId}`);
    const text: string = draft.values?.text ?? "";
    const setText = (next: string) => update({ values: next ? { text: next } : null, dirty: !!next.trim() });
    const saveKeys = useShortcutLabel({ key: "Enter", meta: true });
    const [saving, setSaving] = useState(false);
    const fieldRef = useRef<HTMLTextAreaElement>(null);

    useEffect(() => {
        if (!open) return;
        const timer = window.setTimeout(() => fieldRef.current?.focus(), 30);
        return () => window.clearTimeout(timer);
    }, [open]);

    const submit = async () => {
        const content = text.trim();
        if (!content || saving) return;
        setSaving(true);
        try {
            const saved = await apiFetch<{ notTold?: string[] }>("/notes", { method: "POST", body: JSON.stringify({ entityType, entityId, content, mentions: await mentionsIn(content) }) });
            setText("");
            toast.success("Note added", { description: mentionNotice(saved, entityType) });
            onCreated();
            onClose();
        } catch (error: any) {
            toast.error(error?.message || "Couldn't add the note");
        } finally {
            setSaving(false);
        }
    };

    // Asks before typed text is thrown away (Cancel, Escape or a click outside).
    const canDismiss = useEditorDismissGuard(open && !!text.trim(), open && saving, () => setText(""));
    const requestClose = () => { if (canDismiss(requestClose)) onClose(); };

    return (
        <StandardDialog
            open={open}
            onClose={requestClose}
            title="Add note"
            icon={<NotebookPen className="size-4" />}
            maxWidth="sm"
            actions={
                <>
                    <Button variant="outline" onClick={requestClose} disabled={saving}>Cancel</Button>
                    <Button onClick={submit} disabled={!text.trim()} isLoading={saving}>Add note</Button>
                </>
            }
        >
            <div className="space-y-1.5">
                <Label htmlFor="record-add-note">Note</Label>
                <MentionTextarea
                    id="record-add-note"
                    ref={fieldRef}
                    placeholder="What happened, or what should others know?"
                    value={text}
                    onValueChange={setText}
                    onKeyDown={(event) => { if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); submit(); } }}
                    rows={5}
                />
                <p className="text-xs text-muted-foreground">Type @ to mention someone. {saveKeys} to save.</p>
            </div>
        </StandardDialog>
    );
}
