"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";

/** On a message whose provider never said whether it took it (`canSendAgain` of the message lists). The CRM doesn't send one again by itself. */
export function SendAgainButton({ messageId, name, onDone }: { messageId: string; name: string; onDone: () => void }) {
    const confirm = useConfirm();
    const [sending, setSending] = useState(false);
    const busy = useRef(false);
    const press = async () => {
        if (busy.current) return;
        busy.current = true;
        try {
            if (!(await confirm({ title: "Send this message again?", description: "The provider didn't say whether it took the first one, so the person may get it twice. Check with them or in the provider's own account first.", confirmLabel: "Send again" }))) return;
            setSending(true);
            await apiFetch(`/communications/outbox/${encodeURIComponent(messageId)}/send-again`, { method: "POST" });
            toast.success("Message queued again");
            onDone();
        } catch (error) {
            toast.error(error instanceof Error && error.message ? error.message : "The message couldn't be sent again.");
            // Somebody else pressed, or the provider's answer came: show what is true now.
            if ((error as { status?: number }).status === 409) onDone();
        } finally {
            busy.current = false;
            setSending(false);
        }
    };
    return <Button variant="outline" size="sm" className="shrink-0" isLoading={sending} disabled={sending} aria-label={`Send again: ${name}`} onClick={() => void press()}>Send again</Button>;
}
