"use client";

import { MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useWhatsAppChat } from "@/components/whatsapp/chat-provider";
import { cn } from "@/lib/utils";

// "WhatsApp" on a lead or an opportunity: opens the chat window on that lead. Hidden when WhatsApp isn't available to this
// user. A hidden (masked) number still counts as a number: the server sends to it without showing it.
// `opportunityId`: on an opportunity's page, so a template's opportunity blanks read that opportunity (W13),
// and someone who can't open the lead still reaches the student (owner decision, 27 Dec 2026).
export function WhatsAppButton({ leadId, hasPhone, variant = "header", opportunityId }: { leadId: string; hasPhone: boolean; variant?: "header" | "bar"; opportunityId?: string }) {
    const { enabled, canSend, openLead } = useWhatsAppChat();
    if (!enabled || !canSend) return null;
    const open = () => (hasPhone ? openLead(leadId, { opportunityId }) : toast.info(`This ${opportunityId ? "opportunity" : "lead"} has no valid phone number.`));
    if (variant === "bar") return <button type="button" onClick={open} aria-disabled={!hasPhone || undefined} className={cn("flex min-w-11 flex-col items-center gap-0.5 px-1 py-1 text-xs", !hasPhone && "opacity-50")}><MessageCircle className="size-5" aria-hidden />WhatsApp</button>;
    return <Button type="button" size="sm" variant="outline" onClick={open} aria-disabled={!hasPhone || undefined} className={cn(!hasPhone && "cursor-not-allowed opacity-50 hover:bg-background")}><MessageCircle className="size-4" aria-hidden />WhatsApp</Button>;
}
