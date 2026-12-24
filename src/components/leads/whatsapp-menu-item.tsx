"use client";

import { MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useWhatsAppChat } from "@/components/whatsapp/chat-provider";

type LeadPhone = { id: string; phone?: string | null; phoneHidden?: boolean; phoneReviewReason?: string | null };

/** A number that can be used: a hidden (masked) one counts, one that needs review doesn't. */
export const leadHasUsablePhone = (lead: Omit<LeadPhone, "id">) => (!!lead.phone || !!lead.phoneHidden) && !lead.phoneReviewReason;

// "WhatsApp" in a lead's row menu, under the same rules as WhatsAppButton on the lead page.
export function WhatsAppMenuItem({ lead }: { lead: LeadPhone }) {
    const { enabled, canSend, openLead } = useWhatsAppChat();
    if (!enabled || !canSend) return null;
    return <DropdownMenuItem onSelect={() => { if (leadHasUsablePhone(lead)) openLead(lead.id); else toast.info("This lead has no valid phone number."); }}><MessageCircle className="size-4" />WhatsApp</DropdownMenuItem>;
}
