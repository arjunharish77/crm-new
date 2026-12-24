"use client";

import type { CSSProperties, ReactNode } from "react";
import { useDndContext, useDroppable } from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Code2, ImageIcon, LayoutTemplate } from "lucide-react";
import type { Block, BlockDocument, LeafBlock, RichTextDoc, RichTextInline } from "@/lib/communication-templates/block-document";
import { blockSummary, blockTypeLabel, splitFooter } from "@/components/communications/templates/builder/block-model";
import { STARTER_DESIGNS, type StarterDesign } from "@/components/communications/templates/builder/starter-designs";
import { cn } from "@/lib/utils";

// The design view of the block builder (owner, 23 Dec 2026): the email drawn from its blocks, where a
// block is clicked to edit it and dragged to move it, and a block from the list on the left can be
// dropped where it should go. It is a close sketch, not the email itself: pictures and custom HTML are
// shown as placeholders, and the Preview tab still shows the exact email in its locked frame.

export const PALETTE_PREFIX = "palette:";
export const CANVAS_END = "canvas-end";

const FONTS: Record<string, string> = {
  arial: "Arial, Helvetica, sans-serif", helvetica: "Helvetica, Arial, sans-serif", georgia: "Georgia, serif", times: "'Times New Roman', Times, serif",
  verdana: "Verdana, Geneva, sans-serif", tahoma: "Tahoma, Geneva, sans-serif", trebuchet: "'Trebuchet MS', sans-serif", courier: "'Courier New', Courier, monospace",
};
const HEADING_SIZE = { 1: 26, 2: 21, 3: 17 } as const;
type Look = { linkColor: string; label: (key: string) => string };

function Inline({ content, look }: { content: readonly RichTextInline[] | undefined; look: Look }) {
  return (
    <>
      {(content ?? []).map((node, index) => {
        if (node.type === "hardBreak") return <br key={index} />;
        if (node.type === "variable") return <span key={index} className="rounded bg-primary/10 px-1 text-[0.92em] text-primary">{look.label(node.attrs.key)}</span>;
        let out: ReactNode = node.text;
        for (const mark of node.marks ?? []) {
          if (mark.type === "bold") out = <strong>{out}</strong>;
          else if (mark.type === "italic") out = <em>{out}</em>;
          else if (mark.type === "underline") out = <u>{out}</u>;
          else if (mark.type === "strike") out = <s>{out}</s>;
          else out = <span style={{ color: look.linkColor, textDecoration: "underline" }}>{out}</span>;
        }
        return <span key={index}>{out}</span>;
      })}
    </>
  );
}

function RichText({ doc, look }: { doc: RichTextDoc; look: Look }) {
  return (
    <>
      {doc.content.map((node, index) => {
        if (node.type === "paragraph") return <p key={index} className="mb-2.5 min-h-[1.2em] last:mb-0"><Inline content={node.content} look={look} /></p>;
        if (node.type === "heading") return <p key={index} className="mb-2 font-bold last:mb-0" style={{ fontSize: HEADING_SIZE[node.attrs.level] - 2 }}><Inline content={node.content} look={look} /></p>;
        const items = node.content.map((item, at) => <li key={at}>{item.content.map((paragraph, line) => <span key={line} className="block"><Inline content={paragraph.content} look={look} /></span>)}</li>);
        return node.type === "bulletList" ? <ul key={index} className="mb-2.5 list-disc space-y-0.5 pl-6 last:mb-0">{items}</ul> : <ol key={index} className="mb-2.5 list-decimal space-y-0.5 pl-6 last:mb-0">{items}</ol>;
      })}
    </>
  );
}

const Placeholder = ({ icon, title, note }: { icon: ReactNode; title: string; note: string }) => (
  <div className="flex min-h-16 flex-col items-center justify-center gap-0.5 rounded border border-dashed border-black/20 bg-black/[0.03] px-3 py-3 text-center">
    <span className="flex items-center gap-1.5 text-sm font-medium">{icon}{title}</span>
    <span className="text-xs opacity-70">{note}</span>
  </div>
);

function BlockView({ block, look }: { block: Block | LeafBlock; look: Look }) {
  switch (block.type) {
    case "heading":
      return <p className="font-bold leading-tight" style={{ fontSize: HEADING_SIZE[block.level], textAlign: block.align }}><Inline content={block.content} look={look} /></p>;
    case "text":
      return <div className="text-[15px] leading-relaxed" style={{ textAlign: block.align }}><RichText doc={block.content} look={look} /></div>;
    case "image":
      return <Placeholder icon={<ImageIcon className="size-4" aria-hidden />} title={block.decorative ? "Picture" : block.alt.trim() || "Picture"} note={/^https:\/\/\S+\.\S+/.test(block.src) ? "Pictures show in Preview." : "Add the picture's address on the right."} />;
    case "button":
      return (
        <div style={{ textAlign: block.align }}>
          <span className="rounded-md px-5 py-2.5 text-[15px] font-semibold" style={{ background: block.backgroundColor, color: block.textColor, display: block.fullWidth ? "block" : "inline-block", textAlign: "center" }}>{block.label}</span>
        </div>
      );
    case "divider":
      return <div style={{ paddingBlock: block.paddingY }}><div style={{ borderTop: `${block.thickness}px solid ${block.color}` }} /></div>;
    case "spacer":
      return <div style={{ height: block.height }} className="rounded border border-dashed border-transparent group-hover/block:border-black/20" />;
    case "social":
      return <div className="flex flex-wrap gap-1.5" style={{ justifyContent: block.align === "center" ? "center" : block.align === "right" ? "flex-end" : "flex-start" }}>{block.links.map((link, index) => <span key={index} className="rounded-full border border-black/20 px-2.5 py-0.5 text-xs capitalize">{link.network}</span>)}</div>;
    case "custom_html":
      return <Placeholder icon={<Code2 className="size-4" aria-hidden />} title="Custom HTML" note="It shows in Preview, after it is cleaned on the server." />;
    case "columns":
      return (
        <div className="flex gap-4">
          {block.columns.map((column, index) => (
            <div key={index} className="min-w-0 space-y-2.5" style={{ flex: column.widthPercent ? `0 0 calc(${column.widthPercent}% - 8px)` : "1 1 0" }}>
              {column.blocks.length ? column.blocks.map((leaf) => <BlockView key={leaf.id} block={leaf} look={look} />) : <p className="rounded border border-dashed border-black/20 px-2 py-3 text-center text-xs opacity-70">Empty column</p>}
            </div>
          ))}
        </div>
      );
    case "footer":
    default:
      return (
        <div className="space-y-1 text-xs opacity-80" style={{ textAlign: block.align }}>
          {block.content?.length ? <p><Inline content={block.content} look={look} /></p> : null}
          <p><span style={{ color: look.linkColor, textDecoration: "underline" }}>{block.unsubscribeLabel}</span>{block.showPreferences ? <> · <span style={{ color: look.linkColor, textDecoration: "underline" }}>{block.preferencesLabel}</span></> : null}</p>
          <p>Your postal address</p>
        </div>
      );
  }
}

const frame = (selected: boolean, hasIssue: boolean) => cn(
  "group/block relative block w-full cursor-pointer px-6 py-2.5 text-left outline-none ring-inset transition-shadow hover:ring-1 hover:ring-primary/60 focus-visible:ring-2 focus-visible:ring-primary",
  selected && "ring-2 ring-primary hover:ring-2", hasIssue && !selected && "ring-1 ring-destructive/70",
);
const Tag = ({ block, selected }: { block: Block; selected: boolean }) => (
  <span aria-hidden className={cn("pointer-events-none absolute right-1 top-1 z-[1] rounded bg-primary px-1.5 py-px font-sans text-xs font-medium leading-4 text-primary-foreground", selected ? "block" : "hidden group-hover/block:block")}>{blockTypeLabel(block.type)}</span>
);

function CanvasBlock({ block, selected, hasIssue, onSelect, look }: { block: Block; selected: boolean; hasIssue: boolean; onSelect: (id: string) => void; look: Look }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging, isOver } = useSortable({ id: block.id });
  const { active } = useDndContext();
  const adding = isOver && String(active?.id ?? "").startsWith(PALETTE_PREFIX);
  const style: CSSProperties = { transform: CSS.Translate.toString(transform), transition };
  return (
    <div
      ref={setNodeRef} style={style} {...attributes} {...listeners} data-design-block={block.id}
      role="button" tabIndex={0} aria-pressed={selected} aria-roledescription="block" aria-label={`${blockTypeLabel(block.type)}: ${blockSummary(block)}. Press Enter to edit it.`}
      onClick={() => onSelect(block.id)}
      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onSelect(block.id); } }}
      className={cn(frame(selected, hasIssue), isDragging && "opacity-40", adding && "shadow-[inset_0_3px_0_0_var(--primary)]")}
    >
      <Tag block={block} selected={selected} />
      <BlockView block={block} look={look} />
    </div>
  );
}

/** Shown while a new block is being dragged: anywhere on the email that isn't a block adds it at the end. */
const EndHint = ({ visible, over }: { visible: boolean; over: boolean }) => (
  <div aria-hidden={!visible} className={cn("mx-6 rounded border border-dashed text-center font-sans text-xs", visible ? "my-2 border-primary/50 py-3" : "h-0 border-transparent", over && "bg-primary/10")}>{visible ? "Drop here to add it at the end" : null}</div>
);

export function StarterGallery({ onPick, className }: { onPick: (design: StarterDesign) => void; className?: string }) {
  return (
    <ul aria-label="Ready-made designs" className={cn("grid gap-2 sm:grid-cols-2", className)}>
      {STARTER_DESIGNS.map((design) => (
        <li key={design.id}>
          <button type="button" onClick={() => onPick(design)} className="flex h-full w-full flex-col items-start gap-0.5 rounded-lg border bg-card px-3 py-2 text-left text-foreground hover:border-primary hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span className="text-sm font-medium">{design.name}</span>
            <span className="text-xs text-muted-foreground">{design.description}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function DesignCanvas({ doc, selectedId, onSelect, issueIds, variableLabel, onStarter }: {
  doc: BlockDocument; selectedId: string | null; onSelect: (id: string) => void; issueIds?: ReadonlySet<string>;
  variableLabel: (key: string) => string; onStarter: (design: StarterDesign) => void;
}) {
  const { body, footer } = splitFooter(doc);
  const { active } = useDndContext();
  const adding = String(active?.id ?? "").startsWith(PALETTE_PREFIX);
  // The whole email is the "at the end" drop area: its size doesn't change when a drag starts, so
  // the drop is always found. A block under the pointer wins (the builder's collision rule).
  const { setNodeRef: setEmailRef, isOver: overEnd } = useDroppable({ id: CANVAS_END });
  const look: Look = { linkColor: doc.settings.linkColor, label: variableLabel };
  return (
    <div data-testid="design-canvas" className="rounded-lg border p-3 sm:p-5" style={{ background: doc.settings.backgroundColor }}>
      <div ref={setEmailRef} className="mx-auto w-full max-w-[600px] py-3 shadow-sm" style={{ background: doc.settings.contentBackgroundColor, color: doc.settings.textColor, fontFamily: FONTS[doc.settings.fontFamily] ?? FONTS.arial }}>
        {body.length ? (
          <SortableContext items={body.map((block) => block.id)} strategy={verticalListSortingStrategy}>
            {body.map((block) => <CanvasBlock key={block.id} block={block} selected={selectedId === block.id} hasIssue={!!issueIds?.has(block.id)} onSelect={onSelect} look={look} />)}
          </SortableContext>
        ) : (
          <div className="space-y-3 px-6 py-4 font-sans">
            {/* On the email's own background, in the email's own text colour: the app's text colours
                are for the app's surfaces, and in dark mode they are near-white on this white sheet. */}
            <div className="text-center">
              <LayoutTemplate className="mx-auto size-6 opacity-70" aria-hidden />
              <p className="mt-1 text-sm font-medium">Start from a design, or drag a block here</p>
              <p className="text-xs opacity-70">Everything in a design can be changed afterwards.</p>
            </div>
            <StarterGallery onPick={onStarter} />
          </div>
        )}
        <EndHint visible={adding} over={adding && overEnd} />
        {footer ? (
          <button type="button" data-design-block={footer.id} onClick={() => onSelect(footer.id)} aria-pressed={selectedId === footer.id} aria-label="Footer. Press Enter to edit it." className={cn(frame(selectedId === footer.id, !!issueIds?.has(footer.id)), "mt-1 border-t border-black/10 pt-3")} style={{ fontFamily: "inherit", color: "inherit" }}>
            <Tag block={footer} selected={selectedId === footer.id} />
            <BlockView block={footer} look={look} />
          </button>
        ) : null}
      </div>
    </div>
  );
}
