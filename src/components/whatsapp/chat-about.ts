"use client";

import { createContext, useContext } from "react";

// What a chat was opened from, when that matters to a template: the opportunity whose page the WhatsApp
// button was pressed on (W13). A template's opportunity blanks then read that opportunity, and what is sent
// shows in that opportunity's Activity tab too (owner, 27 Dec 2026).
export type ChatAbout = { leadId: string; opportunityId: string };
export const ChatAboutContext = createContext<ChatAbout | null>(null);
/** The opportunity this lead's chat was opened from, or null. */
export const useChatOpportunity = (leadId: string | null): string | null => {
    const about = useContext(ChatAboutContext);
    return about && leadId && about.leadId === leadId ? about.opportunityId : null;
};
