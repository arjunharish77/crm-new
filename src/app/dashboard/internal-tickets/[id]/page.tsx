"use client";

import { useParams } from "next/navigation";
import { ConversationPage } from "@/components/conversation/record-frame";
import { BackLink } from "@/components/layout/back-link";
import { useTicketSummary } from "@/components/internal-tickets/ticket-summary-provider";
import { TicketView } from "@/components/internal-tickets/ticket-view";

export default function InternalTicketPage() {
    const { id } = useParams<{ id: string }>();
    const { refresh } = useTicketSummary();
    return (
        <ConversationPage back={<BackLink href="/dashboard/internal-tickets" label="Internal tickets" />}>
            <TicketView key={id} ticketId={id} onChanged={refresh} />
        </ConversationPage>
    );
}
