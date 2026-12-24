"use client";

import { useState } from "react";
import { Pencil, Pin, PinOff, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import type { FeedNoteItem } from "@/components/records/feed-note";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { mentionNotice, mentionsIn, MentionTextarea } from "@/components/common/mention-textarea";
import { StandardDialog } from "@/components/common/standard-dialog";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { useConfirm } from "@/components/common/dialogs-provider";

export type NoteChange = { id: string; content?: string; isPinned?: boolean; deleted?: boolean };

/** The list after a note was edited, pinned, unpinned or deleted, before the server's answer refreshes it. */
export function applyNoteChange(items: FeedNoteItem[], change: NoteChange): FeedNoteItem[] {
    if (change.deleted) return items.filter((item) => item.id !== change.id);
    return items.map((item) => {
        if (item.id !== change.id || !item.note) return item;
        const note = { ...item.note, content: change.content ?? item.note.content, isPinned: change.isPinned ?? item.note.isPinned };
        return {
            ...item,
            note,
            outcome: note.isPinned ? { label: "Pinned", tone: "info" } : null,
            excerpt: note.content.split("\n").map((line) => line.trim()).find(Boolean) ?? null,
            details: item.details.map((field) => (field.label === "Note" ? { ...field, value: note.content } : field)),
        };
    });
}

// Edit, Pin and Delete on an opened note. The server lets only the author edit or delete it; anyone who
// may write notes on the record can pin it.
export function NoteActions({ id, note, onChanged }: { id: string; note: NonNullable<FeedNoteItem["note"]>; onChanged: (change: NoteChange) => void }) {
    const confirm = useConfirm();
    const [draft, setDraft] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    const run = async (work: () => Promise<unknown>, done: string, failed: string, change: NoteChange) => {
        if (busy) return false;
        setBusy(true);
        try {
            await work();
            toast.success(done);
            onChanged(change);
            return true;
        } catch (error: any) {
            toast.error(error?.message || failed);
            return false;
        } finally {
            setBusy(false);
        }
    };
    const path = `/notes/${encodeURIComponent(id)}`;
    const saveText = async (content: string) => {
        const saved = await apiFetch<{ notTold?: string[] }>(path, { method: "PATCH", body: JSON.stringify({ content, mentions: await mentionsIn(content) }) });
        const notice = mentionNotice(saved, "record");
        if (notice) toast.info(notice);
    };
    const save = async () => {
        const content = draft?.trim();
        if (!content) return;
        if (await run(() => saveText(content), "Note saved", "Couldn't save the note", { id, content })) setDraft(null);
    };
    const pin = () => run(() => apiFetch(`${path}/pin`, { method: "POST" }), note.isPinned ? "Note unpinned" : "Note pinned", "Couldn't change the pin", { id, isPinned: !note.isPinned });
    const remove = async () => {
        if (!(await confirm({ title: "Delete this note?", description: "Its text stays in the change history as “Note deleted”.", confirmLabel: "Delete note", destructive: true }))) return;
        await run(() => apiFetch(path, { method: "DELETE" }), "Note deleted", "Couldn't delete the note", { id, deleted: true });
    };

    const canDismiss = useEditorDismissGuard(draft !== null && draft !== note.content, draft !== null && busy);
    const closeEditor = () => { if (canDismiss(closeEditor)) setDraft(null); };

    return (
        <div className="flex flex-wrap gap-2">
            {note.canEdit ? <Button size="xs" variant="outline" disabled={busy} onClick={() => setDraft(note.content)}><Pencil className="size-3.5" />Edit</Button> : null}
            <Button size="xs" variant="outline" disabled={busy} onClick={pin}>{note.isPinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}{note.isPinned ? "Unpin" : "Pin"}</Button>
            {note.canEdit ? <Button size="xs" variant="ghost" className="text-destructive" disabled={busy} onClick={remove}><Trash2 className="size-3.5" />Delete</Button> : null}
            <StandardDialog
                open={draft !== null}
                onClose={closeEditor}
                title="Edit note"
                icon={<Pencil className="size-4" />}
                maxWidth="sm"
                actions={<>
                    <Button variant="outline" onClick={closeEditor} disabled={busy}>Cancel</Button>
                    <Button onClick={save} disabled={!draft?.trim() || draft.trim() === note.content} isLoading={busy}>Save changes</Button>
                </>}
            >
                <div className="space-y-1.5">
                    <Label htmlFor={`note-edit-${id}`}>Note</Label>
                    <MentionTextarea id={`note-edit-${id}`} rows={5} value={draft ?? ""} onValueChange={setDraft} />
                    <p className="text-xs text-muted-foreground">Type @ to mention someone.</p>
                </div>
            </StandardDialog>
        </div>
    );
}
