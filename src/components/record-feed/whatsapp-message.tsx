"use client";

import { MessageCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StandardDialog } from "@/components/common/standard-dialog";
import { MessageBubble } from "@/components/whatsapp/message-bubble";
import type { FeedWhatsApp } from "@/types/record-feed";

// A WhatsApp message on the Activity tab (owner, 25 Dec 2026): the opened entry lists each status with its
// time (the entry's own details); this adds "View message", which shows the message as the chat does.

export function WhatsAppMessagePanel({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="flex justify-end">
      <Button type="button" variant="outline" size="sm" onClick={onOpen}><MessageCircle size={14} aria-hidden /> View message</Button>
    </div>
  );
}

export function WhatsAppMessageDialog({ value, onClose }: { value: FeedWhatsApp | null; onClose: () => void }) {
  return (
    <StandardDialog open={!!value} onClose={onClose} title="WhatsApp message" maxWidth="sm" actions={<Button variant="outline" onClick={onClose}>Close</Button>}>
      {value ? <div className="rounded-lg border bg-background p-3"><MessageBubble as="div" message={value.message} chatId={value.chatId} /></div> : null}
    </StandardDialog>
  );
}
