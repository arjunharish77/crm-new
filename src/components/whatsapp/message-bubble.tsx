"use client";

import { Check, CheckCheck, CircleAlert, CircleHelp, Clock, Reply } from "lucide-react";
import { IconButton } from "@/components/ui/icon-button";
import { MessageFile } from "@/components/whatsapp/message-file";
import { TemplateBelow, TemplateTop } from "@/components/whatsapp/template-parts";
import { formatWorkspaceTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { kindName, statusName, type ChatMessage } from "@/lib/whatsapp/chat-types";
import { HIDDEN_PART_NOTE } from "@/lib/whatsapp/hidden-merge";
import type { MessageStatus } from "@/lib/whatsapp/rules";

// One message as the chat shows it. Also used by the lead's Activity tab for "View message".

export const messageText = (message: ChatMessage) => message.body || message.file?.name || kindName(message.kind) || "Message";

// How far our message got, the way WhatsApp shows it (owner, 25 Dec 2026): one tick sent, two delivered,
// two blue read (a brighter blue and thicker, 28 Dec 2026: they looked grey), a red mark when it didn't go. The word is there for screen readers and on hover.
const TICKS: Record<Exclude<MessageStatus, "RECEIVED">, { icon: typeof Check; tone: string }> = {
    QUEUED: { icon: Clock, tone: "text-muted-foreground" },
    SENDING: { icon: Clock, tone: "text-muted-foreground" },
    ACCEPTED: { icon: Check, tone: "text-muted-foreground" },
    SENT: { icon: Check, tone: "text-muted-foreground" },
    DELIVERED: { icon: CheckCheck, tone: "text-muted-foreground" },
    READ: { icon: CheckCheck, tone: "text-message-read [&_svg]:stroke-3" },
    FAILED: { icon: CircleAlert, tone: "text-destructive" },
    UNKNOWN: { icon: CircleHelp, tone: "text-status-warning-foreground" },
};

export function MessageTicks({ status }: { status: MessageStatus }) {
    if (status === "RECEIVED") return null;
    const { icon: Icon, tone } = TICKS[status];
    const word = status === "ACCEPTED" ? statusName.SENT : statusName[status];
    return <span className={cn("inline-flex shrink-0", tone)} title={word}><Icon className="size-4" aria-hidden /><span className="sr-only">{word}</span></span>;
}

export function MessageBubble({ message, chatId, onShown, quoted, onReply, as: Item = "li" }: {
    message: ChatMessage; chatId: string; onShown?: () => void; quoted?: ChatMessage | null; onReply?: (() => void) | null; as?: "li" | "div";
}) {
    const ours = message.direction === "OUT";
    const failed = message.status === "FAILED";
    const label = kindName(message.kind);
    // A template's picture, video, file or place, its offer and its cards (W15). A file is read from the
    // message itself, behind the chat's own permission check.
    const template = message.template;
    const part = (blank: string) => `/api/communications/whatsapp/chats/${chatId}/files/${message.id}?part=${encodeURIComponent(blank)}`;
    return (
        <Item className={cn("group flex items-end gap-1", ours && "flex-row-reverse")}>
            <div className={cn("max-w-[82%] space-y-1 rounded-lg px-3 py-2 text-sm", ours ? "bg-primary/10" : "bg-muted", failed && "border border-destructive/40 bg-card")}>
                <span className="sr-only">{ours ? "We wrote: " : "They wrote: "}</span>
                {message.replyTo ? <p className="line-clamp-2 border-l-2 border-border-strong pl-2 text-xs text-muted-foreground">{quoted ? messageText(quoted) : "An earlier message"}</p> : null}
                {message.file ? <MessageFile message={message} chatId={chatId} onShown={onShown ?? (() => undefined)} />
                    : label ? <p className={cn(message.body ? "text-xs text-muted-foreground" : "italic text-muted-foreground")}>{label}</p> : null}
                {template ? <TemplateTop parts={template} address={part} /> : null}
                {message.body ? <p className={cn("whitespace-pre-wrap break-words", template?.loginCode && "italic text-muted-foreground")}>{message.body}</p> : null}
                {template ? <TemplateBelow parts={template} address={part} /> : null}
                {message.template?.buttons.length ? <ul aria-label="Buttons on this message" className="flex flex-wrap gap-1 pt-1">{message.template.buttons.map((button, index) => <li key={index} className="rounded-md border bg-card px-2 py-0.5 text-xs">{button}</li>)}</ul> : null}
                {/* A value from a field this person may not see is a placeholder in the text above; said once, whatever the number of blanks. */}
                {message.hiddenPart ? <p className="text-xs text-muted-foreground">{HIDDEN_PART_NOTE}</p> : null}
                <p className={cn("flex items-center gap-1 text-xs text-muted-foreground", ours && "justify-end")}>
                    <span className="min-w-0 truncate">{[formatWorkspaceTime(message.at), ours ? (message.campaign ? `Campaign: ${message.campaign}` : message.automatic ? "Automation" : message.senderName) : null, ours && message.campaignTest ? `Test of campaign: ${message.campaignTest}` : null].filter(Boolean).join(" · ")}</span>
                    {ours ? <MessageTicks status={message.status} /> : null}
                </p>
                {ours && message.error && (failed || message.status === "UNKNOWN" || message.status === "QUEUED") ? <p className={cn("text-xs", failed ? "text-destructive" : "text-muted-foreground")}>{failed ? `Not delivered. ${message.error}` : message.error}</p> : null}
            </div>
            {onReply ? <IconButton label="Reply to this message" onClick={onReply} className="opacity-0 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100"><Reply className="size-4" /></IconButton> : null}
        </Item>
    );
}
