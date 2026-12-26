"use client";

import { useState } from "react";
import { UserPlus } from "lucide-react";
import { toast } from "sonner";
import { LeadForm } from "@/app/dashboard/leads/lead-form";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { FormField } from "@/components/common/form-field";
import { RecordPicker, type PickedRecord } from "@/components/common/record-picker";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { apiFetch } from "@/lib/api";
import type { ChatSummary } from "@/lib/whatsapp/chat-types";
import { leadDraftFromChat, type AssignResult } from "@/lib/whatsapp/inbox";

// The inbox page's three windows: assign a chat, add a chat's customer as a lead, start a chat.
// Loaded when one is first opened (inbox-page.tsx).

/**
 * Assigning a chat changes its lead's owner, through the lead's own owner change: the reason (optional, as
 * on the lead itself; owner's answer 19) goes into the assignment history, and a workspace that wants owner
 * changes approved gets a request, not a change.
 */
export function AssignChatDialog({ chat, ownerId, onClose, onDone }: { chat: ChatSummary; ownerId: string | null; onClose: () => void; onDone: (result: AssignResult, to: string) => void }) {
    const [picked, setPicked] = useState<PickedRecord | null>(null);
    const [reason, setReason] = useState("");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const same = !!picked && picked.id === ownerId;

    const save = async () => {
        if (!picked || same || saving) return;
        setSaving(true);
        setError(null);
        try {
            onDone(await apiFetch<AssignResult>(`/communications/whatsapp/chats/${chat.id}/assign`, { method: "POST", body: JSON.stringify({ ownerId: picked.id, reason: reason.trim() || undefined }) }), picked.label);
        } catch (failure) {
            setError((failure as Error)?.message || "The chat couldn't be assigned. Try again.");
        } finally {
            setSaving(false);
        }
    };

    return (
        <StandardDialog
            open onClose={onClose} title="Assign chat" subtitle={`${chat.name}: the lead and its chats go to the person you choose.`} maxWidth="xs"
            actions={<><Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button><Button disabled={!picked || same} isLoading={saving} onClick={() => void save()}>Assign chat</Button></>}
        >
            <UnsavedGuard dirty={!!picked || !!reason.trim()} pending={saving} />
            <div className="space-y-3 pb-1">
                <div className="space-y-1">
                    <Label htmlFor="whatsapp-assign-to">Assign to</Label>
                    <RecordPicker id="whatsapp-assign-to" entity="user" activeOnly value={picked?.id} allowClear={false} placeholder={chat.ownerName || "Choose a person"} invalid={same} describedBy={same ? "whatsapp-assign-same" : undefined} onChange={(_, record) => setPicked(record)} />
                    {same ? <p id="whatsapp-assign-same" className="text-xs text-destructive">That person already owns this lead.</p> : null}
                </div>
                <FormField id="whatsapp-assign-reason" label="Reason (optional)" help="Kept in the lead's assignment history.">
                    <Textarea rows={2} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} />
                </FormField>
                {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
            </div>
        </StandardDialog>
    );
}

/**
 * A chat from someone who isn't a lead yet (owner's answer 18, 25 Dec 2026): the CRM's own Create lead form,
 * with the chat's number filled in, so compulsory fields, dropdowns, field rules and the duplicate warning
 * work as on the Leads page. Saving makes the lead and links the chat to it in one step on the server;
 * Cancel leaves the chat as it was.
 */
export function AddLeadDialog({ chat, onClose, onDone }: { chat: ChatSummary; onClose: () => void; onDone: (leadId: string) => void }) {
    // Worked out once: the form keeps what is typed while the chat's row changes behind it (a new message).
    const [draft] = useState(() => leadDraftFromChat(chat));
    return (
        <StandardDialog open onClose={onClose} title="Create lead" subtitle="From this WhatsApp chat. The chat is linked to the lead when you save, and the lead is yours." icon={<UserPlus className="size-5" />}>
            <LeadForm
                initialData={draft.initialData} fixedPhone={draft.fixedPhone} saveUrl={`/communications/whatsapp/chats/${chat.id}/lead`}
                onSuccess={(lead?: { id?: string; leadId?: string }) => { const leadId = lead?.leadId ?? lead?.id; if (leadId) onDone(leadId); else onClose(); }}
                onCancel={onClose}
            />
        </StandardDialog>
    );
}

/** Writing to a lead for the first time, or finding the chat that is already going on with them. */
export function NewChatDialog({ onClose, onOpened }: { onClose: () => void; onOpened: (chatId: string) => void }) {
    const [opening, setOpening] = useState(false);
    const start = async (leadId: string | null) => {
        if (!leadId || opening) return;
        setOpening(true);
        try {
            onOpened((await apiFetch<{ conversationId: string }>("/communications/whatsapp/chats", { method: "POST", body: JSON.stringify({ leadId }) })).conversationId);
        } catch (failure) {
            toast.error((failure as Error)?.message || "The chat couldn't be opened");
        } finally {
            setOpening(false);
        }
    };
    return (
        <StandardDialog open onClose={onClose} title="New chat" maxWidth="xs" actions={<Button variant="outline" onClick={onClose}>Cancel</Button>}>
            <div className="space-y-1 pb-1">
                <Label htmlFor="whatsapp-inbox-new-chat">Who do you want to write to?</Label>
                <RecordPicker id="whatsapp-inbox-new-chat" entity="lead" value={null} keepSelection={false} disabled={opening} placeholder="Find a lead" onChange={(id) => void start(id)} />
            </div>
        </StandardDialog>
    );
}
