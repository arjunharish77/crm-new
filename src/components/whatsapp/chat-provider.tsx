"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { MessageCircle, X } from "lucide-react";
import { toast } from "sonner";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { lazyWindow } from "@/components/common/lazy-window";
import { ChatAboutContext, type ChatAbout } from "@/components/whatsapp/chat-about";
import { useChatSignal } from "@/components/whatsapp/use-chat-signal";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import type { ChatButtonState } from "@/lib/whatsapp/chat-types";
import { whenLookedAt } from "@/lib/when-changed";
import { OPEN_CHAT_EVENT } from "@/lib/whatsapp/open-chat";
import { useAuth } from "@/providers/auth-provider";

// The WhatsApp chat button, bottom right on every CRM page, and the window it opens (owner decision W2).
// The button is all a page needs up front; the window (chat list, thread, composer, voice notes) is
// downloaded when it is first opened, or a little earlier when the pointer reaches the button.
const loadChatWindow = () => import("@/components/whatsapp/chat-window").then((loaded) => loaded.ChatWindow);
const ChatWindow = lazyWindow(loadChatWindow);
const preloadChatWindow = () => { void loadChatWindow().catch(() => undefined); };
type ChatContext = {
    /** `from.opportunityId`: the opportunity whose page the chat is opened from; its templates read that opportunity (W13). */
    enabled: boolean; canSend: boolean; openLead: (leadId: string, from?: { opportunityId?: string | null }) => void; openChat: (chatId: string) => void;
    /** Reads the unread number again (the inbox page calls it after a chat was read there). */
    refresh: () => void;
};
const Context = createContext<ChatContext>({ enabled: false, canSend: false, openLead: () => undefined, openChat: () => undefined, refresh: () => undefined });
export const useWhatsAppChat = () => useContext(Context);

export function WhatsAppChatProvider({ children }: { children: React.ReactNode }) {
    const { user } = useAuth();
    const moduleOn = useModuleEnabled("COMMUNICATIONS_WHATSAPP");
    const active = !!user?.tenantId && moduleOn;
    const [state, setState] = useState<ChatButtonState>({ enabled: false });
    const [open, setOpen] = useState(false);
    const [chatId, setChatId] = useState<string | null>(null);
    const [about, setAbout] = useState<ChatAbout | null>(null);

    const load = useCallback(() => {
        if (!active) return;
        // A failed refresh keeps the last known count; the next signal tries again.
        apiFetch<ChatButtonState>("/communications/whatsapp/unread").then(setState, () => undefined);
    }, [active]);
    // A tab that was opened in the background asks when it is first looked at.
    useEffect(() => {
        if (!active) { setState({ enabled: false }); return; }
        return whenLookedAt(load);
    }, [active, load]);
    useChatSignal(state.enabled ? state.ref : null, load);

    // Other things in this corner (the incoming call window, the end of a page) make room for the button.
    const enabled = state.enabled;
    useEffect(() => {
        if (!enabled) return;
        document.documentElement.dataset.chatButton = "on";
        return () => { delete document.documentElement.dataset.chatButton; };
    }, [enabled]);

    useEffect(() => {
        if (!enabled || !open) return;
        document.documentElement.dataset.chatWindow = "open";
        return () => { delete document.documentElement.dataset.chatWindow; };
    }, [enabled, open]);

    // From the list, a notification or the inbox: not from an opportunity's page.
    const openChat = useCallback((id: string) => { setAbout(null); setChatId(id); setOpen(true); }, []);
    // Back to the list: the next chat isn't opened from that opportunity any more.
    const showChat = useCallback((id: string | null) => { if (!id) setAbout(null); setChatId(id); }, []);
    const openLead = useCallback((leadId: string, from?: { opportunityId?: string | null }) => {
        preloadChatWindow();
        apiFetch<{ conversationId: string }>("/communications/whatsapp/chats", { method: "POST", body: JSON.stringify({ leadId, ...(from?.opportunityId ? { opportunityId: from.opportunityId } : {}) }) })
            .then((result) => { openChat(result.conversationId); setAbout(from?.opportunityId ? { leadId, opportunityId: from.opportunityId } : null); }, (error) => toast.error(error?.message || "The chat couldn't be opened"));
    }, [openChat]);
    useEffect(() => {
        if (!enabled) return;
        const onOpen = (event: Event) => { event.preventDefault(); openChat((event as CustomEvent<{ chatId: string }>).detail.chatId); };
        window.addEventListener(OPEN_CHAT_EVENT, onOpen);
        return () => window.removeEventListener(OPEN_CHAT_EVENT, onOpen);
    }, [enabled, openChat]);
    const button = useRef<HTMLButtonElement>(null);
    const close = useCallback(() => { setOpen(false); requestAnimationFrame(() => button.current?.focus()); }, []);
    const canSend = state.enabled && state.canSend;
    const value = useMemo(() => ({ enabled, canSend, openLead, openChat, refresh: load }), [enabled, canSend, openLead, openChat, load]);

    const unread = state.enabled ? state.unread : 0;
    const label = open ? "Close WhatsApp chats" : unread ? `WhatsApp chats, ${unread} unread` : "WhatsApp chats";
    return (
        <Context.Provider value={value}>
            {children}
            {state.enabled ? (
                <>
                    {open ? <ChatAboutContext.Provider value={about}><ChatWindow chatId={chatId} onChat={showChat} onClose={close} numbers={state.numbers} canSend={state.canSend} canUseLeads={state.canUseLeads} isAdmin={state.isAdmin} onRead={load} /></ChatAboutContext.Provider> : null}
                    <button
                        ref={button} type="button" aria-label={label} title={label} aria-expanded={open} aria-controls="whatsapp-window" onClick={() => setOpen((current) => !current)} onPointerEnter={preloadChatWindow} onFocus={preloadChatWindow}
                        className={cn("fixed bottom-20 right-4 xl:right-[calc(1rem+var(--help-panel,0px))] z-40 flex size-12 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-dialog transition hover:brightness-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 md:bottom-4", open && "max-md:hidden")}
                    >
                        {open ? <X className="size-5" aria-hidden /> : <MessageCircle className="size-6" aria-hidden />}
                        {unread && !open ? (
                            <span aria-hidden className="absolute -right-1 -top-1 flex min-w-5 items-center justify-center rounded-full bg-destructive px-1 text-xs font-medium leading-5 tabular-nums text-destructive-foreground">{unread > 99 ? "99+" : unread}</span>
                        ) : null}
                    </button>
                </>
            ) : null}
        </Context.Provider>
    );
}
