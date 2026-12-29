import { Fragment } from "react";
import { safeHref, type MessageDoc, type MessageInline, type MessageParagraph } from "@/lib/internal-tickets/message-doc";
import { cn } from "@/lib/utils";

// A message drawn from its document, never from HTML.

function Inline({ part, meId }: { part: MessageInline; meId?: string }) {
    if (part.type === "hardBreak") return <br />;
    if (part.type === "mention") return <span className={cn("rounded px-1 font-medium", part.attrs.id === meId ? "bg-status-warning text-status-warning-foreground" : "bg-selected text-primary")}>@{part.attrs.label}</span>;
    return (part.marks ?? []).reduce<React.ReactNode>((inside, mark) => {
        if (mark.type === "bold") return <strong>{inside}</strong>;
        if (mark.type === "italic") return <em>{inside}</em>;
        if (mark.type === "underline") return <u>{inside}</u>;
        if (mark.type === "strike") return <s>{inside}</s>;
        const href = "attrs" in mark ? safeHref(mark.attrs.href) : null;
        return href ? <a href={href} target="_blank" rel="noopener noreferrer nofollow" className="text-primary underline [overflow-wrap:anywhere]">{inside}</a> : inside;
    }, part.text);
}
const Line = ({ node, meId }: { node: MessageParagraph; meId?: string }) => <>{node.content?.length ? node.content.map((part, index) => <Inline key={index} part={part} meId={meId} />) : <br />}</>;

export function MessageBody({ doc, meId, className }: { doc: MessageDoc; meId?: string; className?: string }) {
    return (
        <div className={cn("min-w-0 text-sm [overflow-wrap:anywhere]", className)}>
            {doc.content.map((block, index) => {
                if (block.type === "paragraph") return <p key={index}><Line node={block} meId={meId} /></p>;
                const List = block.type === "orderedList" ? "ol" : "ul";
                return <List key={index} className={cn("pl-5", block.type === "orderedList" ? "list-decimal" : "list-disc")}>{block.content.map((item, at) => <li key={at}>{item.content.map((node, line) => <Fragment key={line}>{line ? <br /> : null}<Line node={node} meId={meId} /></Fragment>)}</li>)}</List>;
            })}
        </div>
    );
}
