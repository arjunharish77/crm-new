"use client";

import { FileText, ImageIcon, MapPin, Timer, Video } from "lucide-react";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { fileSize } from "@/lib/whatsapp/files";
import { MEDIA_NAMES, type PreviewLocation, type PreviewMedia } from "@/lib/whatsapp/templates";

// The parts of a template that aren't its words (W15), drawn the same way wherever a template is shown:
// the settings, the chat's form, a sent message, the campaign's preview. Small on purpose: a compact row
// or box for each part, as the design system's compact rule asks.

export type ShownMedia = PreviewMedia & { size?: number | null };
type Card = { media: ShownMedia | null; body: string; buttons: string[] };
export type TemplateParts = {
    header?: string | null; body?: string | null; footer?: string | null; buttons?: string[];
    media?: ShownMedia | null; location?: PreviewLocation | null; offer?: { text: string; ends: string | null; endsAt?: string | null } | null; cards?: Card[];
};

const ICONS = { IMAGE: ImageIcon, VIDEO: Video, DOCUMENT: FileText } as const;

/**
 * A heading's picture, video or file. With `address` (a sent message's or a default file's own address,
 * behind the session) a picture or video is shown and a file can be downloaded; without it, or while no
 * file is chosen, a box names what goes there.
 */
export function TemplateMedia({ media, address }: { media: ShownMedia; address?: string | null }) {
    const Icon = ICONS[media.kind];
    const name = media.name || MEDIA_NAMES[media.kind];
    if (address && media.name && media.kind === "IMAGE") {
        return (
            <a href={address} target="_blank" rel="noreferrer" className="block">
                {/* A private file behind a session check: the image optimiser can't fetch it. */}
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={address} alt={name} loading="lazy" className="max-h-44 rounded-md" />
            </a>
        );
    }
    if (address && media.name && media.kind === "VIDEO") return <video controls preload="metadata" src={address} aria-label={name} className="max-h-44 max-w-full rounded-md" />;
    const line = (
        <>
            <Icon className="size-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-words">{media.name ?? `${MEDIA_NAMES[media.kind]}: not chosen yet`}{media.name && media.size ? <span className="text-muted-foreground"> · {fileSize(media.size)}</span> : null}</span>
        </>
    );
    if (address && media.name) return <a href={`${address}${address.includes("?") ? "&" : "?"}download`} download className="flex items-center gap-2 rounded-md bg-card/70 px-2 py-1.5 text-xs font-medium hover:underline">{line}</a>;
    return <p className="flex items-center gap-2 rounded-md bg-card/70 px-2 py-1.5 text-xs text-muted-foreground">{line}</p>;
}

function Buttons({ buttons, label }: { buttons: string[]; label?: string }) {
    if (!buttons.length) return null;
    return <ul aria-label={label} className="flex flex-wrap gap-1 pt-1">{buttons.map((button, index) => <li key={index} className="rounded-md border bg-card px-2 py-0.5 text-xs">{button}</li>)}</ul>;
}

/** What sits above a template's words: its picture, video, file or place. */
export function TemplateTop({ parts, address }: { parts: TemplateParts; address?: (blank: string) => string | null }) {
    const place = parts.location;
    return (
        <>
            {parts.media ? <TemplateMedia media={parts.media} address={address?.("header.media")} /> : null}
            {place ? (
                <p className="flex items-start gap-2 rounded-md bg-card/70 px-2 py-1.5 text-xs">
                    <MapPin className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 break-words">
                        {place.point ? <><span className="font-medium">{place.name || "A place on the map"}</span>{place.address ? <span className="text-muted-foreground"> · {place.address}</span> : null}<span className="text-muted-foreground tabular-nums"> · {place.point}</span></> : <span className="text-muted-foreground">Place: not chosen yet</span>}
                    </span>
                </p>
            ) : null}
        </>
    );
}

/** What sits below a template's words: a limited-time offer's line and a carousel's cards, side by side. */
export function TemplateBelow({ parts, address }: { parts: TemplateParts; address?: (blank: string) => string | null }) {
    const offer = parts.offer;
    const ends = offer ? (offer.endsAt ? formatWorkspaceDateTime(offer.endsAt) : offer.ends) : null;
    return (
        <>
            {offer ? (
                <p className="flex items-start gap-2 rounded-md bg-card/70 px-2 py-1.5 text-xs">
                    <Timer className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="min-w-0 break-words"><span className="font-medium">{offer.text}</span>{ends ? <span className="text-muted-foreground"> · Ends {ends}</span> : null}</span>
                </p>
            ) : null}
            {parts.cards?.length ? (
                <ul aria-label="Cards to swipe through" className="flex gap-2 overflow-x-auto pb-1">
                    {parts.cards.map((card, index) => (
                        <li key={index} className="w-40 shrink-0 space-y-1 rounded-md border bg-card p-2 text-xs">
                            <p className="text-[11px] font-medium text-muted-foreground">Card {index + 1}</p>
                            {card.media ? <TemplateMedia media={card.media} address={address?.(`card.${index}.header.media`)} /> : null}
                            {card.body ? <p className="whitespace-pre-wrap break-words">{card.body}</p> : null}
                            <Buttons buttons={card.buttons} />
                        </li>
                    ))}
                </ul>
            ) : null}
        </>
    );
}

/** A whole template as a chat bubble: top, words, what sits below, buttons. */
export function TemplateBubble({ parts, label, address }: { parts: TemplateParts; label: string; address?: (blank: string) => string | null }) {
    return (
        <div className="min-w-0 space-y-1 rounded-lg bg-primary/10 px-3 py-2 text-sm" aria-label={label} role="group">
            <TemplateTop parts={parts} address={address} />
            {parts.header ? <p className="break-words font-semibold">{parts.header}</p> : null}
            {parts.body ? <p className="whitespace-pre-wrap break-words">{parts.body}</p> : null}
            <TemplateBelow parts={{ offer: parts.offer }} />
            {parts.footer ? <p className="text-xs text-muted-foreground">{parts.footer}</p> : null}
            <Buttons buttons={parts.buttons ?? []} />
            <TemplateBelow parts={{ cards: parts.cards }} address={address} />
        </div>
    );
}
