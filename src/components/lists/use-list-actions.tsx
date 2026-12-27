"use client";

import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { describeLeadListUsage, leadListRights, type LeadListUsage } from "@/lib/lead-lists";
import { useAuth } from "@/providers/auth-provider";
import { useConfirm } from "@/components/common/dialogs-provider";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";

type ListRow = { id: string; name: string; description?: string | null; createdBy?: string | null };

function RenameForm({ list, onClose, onSaved }: { list: ListRow; onClose: () => void; onSaved: () => void }) {
    const [name, setName] = useState(list.name);
    const [description, setDescription] = useState(list.description ?? "");
    const [saving, setSaving] = useState(false);
    const dirty = name !== list.name || description !== (list.description ?? "");
    const save = async () => {
        if (!name.trim() || saving) return;
        setSaving(true);
        try {
            await apiFetch(`/lead-lists/${list.id}`, { method: "PATCH", body: JSON.stringify({ name, description }) });
            toast.success("List saved");
            onSaved();
            onClose();
        } catch (error: any) {
            toast.error(error?.message || "The list couldn't be saved");
            setSaving(false);
        }
    };
    return (
        <StandardDialog
            open
            onClose={onClose}
            title="Rename list"
            maxWidth="xs"
            actions={<>
                <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
                <Button onClick={save} isLoading={saving} disabled={!name.trim() || !dirty}>Save changes</Button>
            </>}
        >
            <UnsavedGuard dirty={dirty} pending={saving} />
            <div className="space-y-3 pb-1">
                <div className="space-y-1">
                    <Label htmlFor="rename-list-name">Name</Label>
                    <Input id="rename-list-name" value={name} autoFocus onChange={(event) => setName(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && dirty) void save(); }} />
                </div>
                <div className="space-y-1">
                    <Label htmlFor="rename-list-description">Description (optional)</Label>
                    <Input id="rename-list-description" value={description} onChange={(event) => setDescription(event.target.value)} />
                </div>
            </div>
        </StandardDialog>
    );
}

/** Rename and delete for a list, the same on the Lists page and on the list's own page. Render `dialog` once. */
export function useListActions({ onRenamed, onDeleted }: { onRenamed: () => void; onDeleted: () => void }): {
    rightsFor: (list: ListRow | null | undefined) => { rename: boolean; remove: boolean };
    rename: (list: ListRow) => void;
    remove: (list: ListRow) => Promise<void>;
    dialog: ReactNode;
} {
    const { user } = useAuth();
    const confirm = useConfirm();
    const [renaming, setRenaming] = useState<ListRow | null>(null);
    const [inUse, setInUse] = useState<{ name: string; usedBy: string } | null>(null);

    const remove = async (list: ListRow) => {
        try {
            const { usage } = await apiFetch<{ usage: LeadListUsage }>(`/lead-lists/${list.id}/usage`);
            const usedBy = describeLeadListUsage(usage);
            if (usedBy) return setInUse({ name: list.name, usedBy });
            if (!(await confirm({ title: `Delete "${list.name}"?`, description: "The leads in it aren't deleted. The list itself can't be brought back.", confirmLabel: "Delete list", destructive: true }))) return;
            await apiFetch(`/lead-lists/${list.id}`, { method: "DELETE" });
            toast.success("List deleted");
            onDeleted();
        } catch (error: any) {
            toast.error(error?.message || "The list couldn't be deleted");
        }
    };

    return {
        rightsFor: (list) => leadListRights(user as Parameters<typeof leadListRights>[0], list),
        rename: setRenaming,
        remove,
        dialog: <>
            {renaming ? <RenameForm key={renaming.id} list={renaming} onClose={() => setRenaming(null)} onSaved={onRenamed} /> : null}
            <StandardDialog open={!!inUse} onClose={() => setInUse(null)} title="This list is in use" maxWidth="xs" actions={<Button onClick={() => setInUse(null)}>Close</Button>}>
                <p className="pb-1 text-sm">&ldquo;{inUse?.name}&rdquo; is used by {inUse?.usedBy}. Choose another list there first, then delete this one.</p>
            </StandardDialog>
        </>,
    };
}
