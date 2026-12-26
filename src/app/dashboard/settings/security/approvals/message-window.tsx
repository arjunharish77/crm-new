"use client";

import { StandardDialog } from "@/components/common/standard-dialog";
import { Button } from "@/components/ui/button";
import type { ApprovalMessage } from "@/lib/approval-message";

const KINDS: Record<string, string> = { EMAIL: "Email", SMS: "SMS", WHATSAPP: "WhatsApp message" };
export const messageKind = (channel: string) => KINDS[channel] ?? "Message";

/** The whole message a person asks to send, for the admin who decides. */
export function MessageWindow({ message, from, busy, onClose, onApprove, onReject }: {
    message: ApprovalMessage;
    from: string | null;
    busy: boolean;
    onClose: () => void;
    onApprove?: () => void;
    onReject?: () => void;
}) {
    return (
        <StandardDialog
            open
            onClose={() => { if (!busy) onClose(); }}
            title={message.subject || messageKind(message.channel)}
            subtitle={`${messageKind(message.channel)} from ${from ?? "someone"} to ${message.to ?? "an unknown address"}`}
            actions={(
                <>
                    <Button variant="outline" onClick={onClose} disabled={busy}>Close</Button>
                    {onReject ? <Button variant="outline" onClick={onReject} disabled={busy}>Reject</Button> : null}
                    {onApprove ? <Button onClick={onApprove} disabled={busy}>Approve</Button> : null}
                </>
            )}
        >
            <p className="max-h-[50dvh] overflow-y-auto whitespace-pre-wrap break-words text-sm">{message.text}</p>
        </StandardDialog>
    );
}
