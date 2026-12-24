"use client";

import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useDraggable, useSensor, useSensors, type Announcements, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { AlertCircle, ArrowDown, ArrowUp, Copy, GripVertical, LayoutTemplate, Lock, Plus, Trash2 } from "lucide-react";
import type { Block, BlockDocument } from "@/lib/communication-templates/block-document";
import { Button } from "@/components/ui/button";
import { MAX_BLOCKS, PALETTE, blockSummary, blockTypeLabel, splitFooter } from "@/components/communications/templates/builder/block-model";
import { cn } from "@/lib/utils";

// Communications P3 WP-3C: the block canvas. Blocks are reordered with @dnd-kit (pointer and
// keyboard: focus a handle, press Space to lift, arrow keys to move, Space to drop, Escape to
// cancel; screen-reader announcements describe each step). Every block also has Move up / Move
// down / Duplicate / Delete buttons, so nothing needs dragging. The footer is pinned last and,
// for marketing templates, can't be removed (FOOTER_REQUIRED).

export type CanvasActions = {
  onSelect: (id: string) => void;
  onReorder: (activeId: string, overId: string) => void;
  onMove: (id: string, delta: -1 | 1) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  onAdd: (type: Block["type"]) => void;
  onToggleFooter: (on: boolean) => void;
  /** UI audit TB-09: one click for Heading, Text and Button on an empty canvas. Optional. */
  onStarter?: () => void;
};

function label(block: Block) {
  return `${blockTypeLabel(block.type)}: ${blockSummary(block)}`.slice(0, 120);
}

/** The row actions a list of blocks needs (the canvas, and each column of a Columns block). */
export type RowActions = Pick<CanvasActions, "onSelect" | "onReorder" | "onMove" | "onDuplicate" | "onDelete">;

function SortableBlock({ block, index, count, selected, actions, hasIssue }: { block: Block; index: number; count: number; selected: boolean; actions: RowActions; hasIssue: boolean }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: block.id });
  const name = blockTypeLabel(block.type);
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-block-id={block.id}
      data-has-issue={hasIssue || undefined}
      className={cn("group flex items-center gap-2 rounded-xl border bg-card px-2 py-2", hasIssue && "border-destructive/60", selected && "border-primary ring-2 ring-primary/20", isDragging && "opacity-60 shadow-md")}
    >
      <button
        type="button"
        className="cursor-grab rounded-md p-1 text-muted-foreground hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Reorder ${name} (block ${index + 1} of ${count}). Press space to lift, arrow keys to move.`}
        {...attributes}
        {...listeners}
      >
        <GripVertical className="size-4" />
      </button>
      <button type="button" onClick={() => actions.onSelect(block.id)} aria-pressed={selected} className="min-w-0 flex-1 rounded-md px-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="flex items-center gap-1 text-sm font-medium">
          {name}
          {hasIssue ? <><AlertCircle className="size-3.5 text-destructive" aria-hidden /><span className="sr-only">(has a problem to fix)</span></> : null}
        </span>
        <span className="block truncate text-xs text-muted-foreground">{blockSummary(block)}</span>
      </button>
      <div className="flex shrink-0 items-center gap-0.5">
        <Button type="button" variant="ghost" size="icon-xs" aria-label={`Move ${name} up`} disabled={index === 0} onClick={() => actions.onMove(block.id, -1)}><ArrowUp /></Button>
        <Button type="button" variant="ghost" size="icon-xs" aria-label={`Move ${name} down`} disabled={index === count - 1} onClick={() => actions.onMove(block.id, 1)}><ArrowDown /></Button>
        <Button type="button" variant="ghost" size="icon-xs" aria-label={`Duplicate ${name}`} onClick={() => actions.onDuplicate(block.id)}><Copy /></Button>
        <Button type="button" variant="ghost" size="icon-xs" aria-label={`Delete ${name}`} onClick={() => actions.onDelete(block.id)}><Trash2 /></Button>
      </div>
    </li>
  );
}

/**
 * A sortable list of block rows: select, drag (pointer or keyboard) or Move up / down, Duplicate, Delete.
 * Used for the email's blocks and, since TB-25 (21 Dec 2026), for the blocks inside each column.
 */
export function BlockRowList({ blocks, selectedId, actions, listLabel, issueIds }: { blocks: readonly Block[]; selectedId: string | null; actions: RowActions; listLabel: string; issueIds?: ReadonlySet<string> }) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const byId = new Map(blocks.map((block) => [block.id, block]));
  const position = (id: string | number) => blocks.findIndex((block) => block.id === id) + 1;
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${label(byId.get(String(active.id))!)}. It is block ${position(active.id)} of ${blocks.length}.`,
    onDragOver: ({ active, over }) => (over ? `${blockTypeLabel(byId.get(String(active.id))!.type)} moved to position ${position(over.id)} of ${blocks.length}.` : "Not over a position."),
    onDragEnd: ({ active, over }) => (over ? `Dropped ${blockTypeLabel(byId.get(String(active.id))!.type)} at position ${position(over.id)} of ${blocks.length}.` : "Dropped."),
    onDragCancel: ({ active }) => `Cancelled. ${blockTypeLabel(byId.get(String(active.id))!.type)} stayed at position ${position(active.id)}.`,
  };
  const onDragEnd = (event: DragEndEvent) => {
    if (event.over && event.active.id !== event.over.id) actions.onReorder(String(event.active.id), String(event.over.id));
  };
  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd} accessibility={{ announcements, screenReaderInstructions: { draggable: "To reorder a block, press space to lift it, use the arrow keys to move it, press space again to drop it, or escape to cancel." } }}>
      <SortableContext items={blocks.map((block) => block.id)} strategy={verticalListSortingStrategy}>
        <ol className="space-y-2" aria-label={listLabel}>
          {blocks.map((block, index) => (
            <SortableBlock key={block.id} block={block} index={index} count={blocks.length} selected={selectedId === block.id} actions={actions} hasIssue={!!issueIds?.has(block.id)} />
          ))}
        </ol>
      </SortableContext>
    </DndContext>
  );
}

const PALETTE_ITEM = "flex min-w-0 items-start gap-1.5 rounded-lg border bg-card px-2 py-1.5 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";
type PaletteEntry = (typeof PALETTE)[number];
const PaletteLabel = ({ entry }: { entry: PaletteEntry }) => (
  <>
    <Plus className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
    <span className="min-w-0">
      <span className="block text-xs font-medium">{entry.label}</span>
      <span className="block truncate text-xs text-muted-foreground">{entry.description}</span>
    </span>
  </>
);
/** A palette entry that can also be dragged onto the design (the builder's own DndContext takes the drop). A click still adds it. */
function DraggablePaletteItem({ entry, disabled, onAdd }: { entry: PaletteEntry; disabled: boolean; onAdd: () => void }) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: `palette:${entry.type}`, disabled });
  return (
    <button ref={setNodeRef} type="button" disabled={disabled} onClick={onAdd} {...listeners} aria-roledescription={attributes["aria-roledescription"]} title="Click to add it, or drag it onto the email" className={cn(PALETTE_ITEM, "cursor-grab", isDragging && "opacity-50")}>
      <PaletteLabel entry={entry} />
    </button>
  );
}

export function BlockCanvas({ doc, selectedId, purpose, actions, issueIds, dragPalette }: { doc: BlockDocument; selectedId: string | null; purpose: string; actions: CanvasActions; issueIds?: ReadonlySet<string>; /** Palette entries can be dragged onto the design view. */ dragPalette?: boolean }) {
  const { body, footer } = splitFooter(doc);
  const full = doc.blocks.length >= MAX_BLOCKS;
  const marketing = purpose === "MARKETING";
  const selectedBody = selectedId ? body.find((block) => block.id === selectedId) : undefined;
  return (
    <div className="space-y-3" data-testid="block-canvas">
      <div role="group" aria-label="Add a block" aria-describedby="block-palette-where" className="grid grid-cols-2 gap-1">
        {PALETTE.map((entry) => dragPalette ? (
          <DraggablePaletteItem key={entry.type} entry={entry} disabled={full} onAdd={() => actions.onAdd(entry.type)} />
        ) : (
          <button key={entry.type} type="button" disabled={full} onClick={() => actions.onAdd(entry.type)} className={PALETTE_ITEM}>
            <PaletteLabel entry={entry} />
          </button>
        ))}
      </div>
      <p id="block-palette-where" className="text-xs text-muted-foreground">
        {full ? `The email has the most blocks allowed (${MAX_BLOCKS}).` : selectedBody ? `New blocks go below the selected ${blockTypeLabel(selectedBody.type).toLowerCase()} block.` : "New blocks go at the end, above the footer."}
      </p>
      {body.length ? (
        <BlockRowList blocks={body} selectedId={selectedId} actions={actions} listLabel="Email blocks" issueIds={issueIds} />
      ) : (
        <div className="space-y-2 rounded-xl border border-dashed p-4 text-center">
          <LayoutTemplate className="mx-auto size-6 text-muted-foreground" aria-hidden />
          <p className="text-sm font-medium">No blocks yet</p>
          <p className="text-xs text-muted-foreground">A simple email is a Heading, then Text, then a Button. Pick blocks above, or start with that layout.</p>
          {actions.onStarter ? <Button type="button" size="xs" variant="outline" disabled={full} onClick={actions.onStarter}>Start with a basic layout</Button> : null}
        </div>
      )}
      {footer ? (
        <div data-block-id={footer.id} className={cn("flex items-center gap-2 rounded-xl border border-dashed bg-muted/40 px-3 py-2", issueIds?.has(footer.id) && "border-destructive/60", selectedId === footer.id && "border-primary ring-2 ring-primary/20")}>
          <Lock className="size-4 text-muted-foreground" aria-hidden />
          <button type="button" onClick={() => actions.onSelect(footer.id)} aria-pressed={selectedId === footer.id} className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span className="block text-sm font-medium">Footer (always last)</span>
            <span className="block truncate text-xs text-muted-foreground">{blockSummary(footer)}</span>
          </button>
          {!marketing ? <Button type="button" variant="ghost" size="xs" onClick={() => actions.onToggleFooter(false)}>Remove</Button> : <span className="text-xs text-muted-foreground">Required for marketing</span>}
        </div>
      ) : (
        <Button type="button" variant="outline" size="xs" onClick={() => actions.onToggleFooter(true)}><Plus /> Add the compliance footer</Button>
      )}
    </div>
  );
}
