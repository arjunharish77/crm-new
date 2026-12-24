"use client";

import { useState } from "react";
import { FileText } from "lucide-react";
import type { ChatMessage } from "@/lib/whatsapp/chat-types";
import { kindName } from "@/lib/whatsapp/chat-types";
import { fileSize } from "@/lib/whatsapp/files";

/** A photo, voice message, video or document in a chat. Loaded through the chat's own permission check. */
export function MessageFile({ message, chatId, onShown }: { message: ChatMessage; chatId: string; onShown: () => void }) {
    const file = message.file!;
    const name = file.name || kindName(message.kind) || "File";
    if (file.state === "PENDING") return <p className="italic text-muted-foreground">{name}: on its way…</p>;
    // The server says why when it chose not to copy the file (daily limit, storage full); otherwise the usual line.
    if (file.state !== "READY") return <p className="italic text-muted-foreground">{name}: {file.reason ?? <>this file couldn&apos;t be fetched from WhatsApp. Ask the customer to send it again.</>}</p>;
    const address = `/api/communications/whatsapp/chats/${chatId}/files/${message.id}`;
    const type = file.type?.split("/")[0];
    if (type === "image") {
        return (
            <a href={address} target="_blank" rel="noreferrer" className="block">
                {/* A private file behind a session check: the image optimiser can't fetch it. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={address} alt={file.name || "Photo"} onLoad={onShown} className={message.kind === "STICKER" ? "max-h-28" : "max-h-60 rounded-md"} />
            </a>
        );
    }
    if (type === "audio") return <Sound address={address} name={name} />;
    if (type === "video") return <video controls preload="metadata" src={address} aria-label={name} onLoadedMetadata={onShown} className="max-h-60 max-w-full rounded-md" />;
    return (
        <a href={`${address}?download`} download className="flex items-center gap-2 font-medium hover:underline">
            <FileText className="size-5 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{name}{file.size ? <span className="font-normal text-muted-foreground"> · {fileSize(file.size)}</span> : null}</span>
        </a>
    );
}

/** Older Safari versions can't play WhatsApp's voice format; there it is a download. */
function Sound({ address, name }: { address: string; name: string }) {
    const [unplayable, setUnplayable] = useState(false);
    if (unplayable) return <a href={`${address}?download`} download className="font-medium hover:underline">{name}: download to listen</a>;
    return <audio controls preload="metadata" src={address} aria-label={name} onError={() => setUnplayable(true)} className="h-10 w-64 max-w-full" />;
}
