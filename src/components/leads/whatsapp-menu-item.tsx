"use client";

import { MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { useWhatsAppChat } from "@/components/whatsapp/chat-provider";

type LeadPhone = { id: string; phone?: string | null; phoneHidden?: boolean; phoneReviewReason?: string | null };

/** A number that can be used: a hidden (masked) one counts, one that needs review doesn't. */
export const leadHasUsablePhone = (lead: Omit<LeadPhone, "id">) => (!!lead.phone || !!lead.phoneHidden) && !lead.phoneReviewReason;

// "WhatsApp" in a row menu, under the same rules as WhatsAppButton on the record's page. For an opportunity:
// its lead's id with the opportunity's own number, and `opportunityId`.
export function WhatsAppMenuItem({ lead, opportunityId }: { lead: LeadPhone; opportunityId?: string }) {
    const { enabled, canSend, openLead } = useWhatsAppChat();
    if (!enabled || !canSend) return null;
    return <DropdownMenuItem onSelect={() => { if (leadHasUsablePhone(lead)) openLead(lead.id, { opportunityId }); else toast.info(`This ${opportunityId ? "opportunity" : "lead"} has no valid phone number.`); }}><MessageCircle className="size-4" />WhatsApp</DropdownMenuItem>;
}
