"use client";

import { createContext, useContext } from "react";

// What a chat was opened from, when that matters to a template: the opportunity whose page the WhatsApp
// button was pressed on (W13). A template's opportunity blanks then read that opportunity.
export type ChatAbout = { leadId: string; opportunityId: string };
export const ChatAboutContext = createContext<ChatAbout | null>(null);
/** The opportunity this lead's chat was opened from, or null. */
export const useChatOpportunity = (leadId: string | null): string | null => {
    const about = useContext(ChatAboutContext);
    return about && leadId && about.leadId === leadId ? about.opportunityId : null;
};
