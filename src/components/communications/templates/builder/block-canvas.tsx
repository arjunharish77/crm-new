"use client";

import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type Announcements, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ArrowDown, ArrowUp, Copy, GripVertical, Lock, Plus, Trash2 } from "lucide-react";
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
};

function label(block: Block) {
  return `${blockTypeLabel(block.type)}: ${blockSummary(block)}`.slice(0, 120);
}

function SortableBlock({ block, index, count, selected, actions }: { block: Block; index: number; count: number; selected: boolean; actions: CanvasActions }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: block.id });
  const name = blockTypeLabel(block.type);
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      data-block-id={block.id}
      className={cn("group flex items-center gap-2 rounded-xl border bg-card px-2 py-2", selected && "border-primary ring-2 ring-primary/20", isDragging && "opacity-60 shadow-md")}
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
        <span className="block text-sm font-medium">{name}</span>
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

export function BlockCanvas({ doc, selectedId, purpose, actions }: { doc: BlockDocument; selectedId: string | null; purpose: string; actions: CanvasActions }) {
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const { body, footer } = splitFooter(doc);
  const byId = new Map(body.map((block) => [block.id, block]));
  const position = (id: string | number) => body.findIndex((block) => block.id === id) + 1;
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${label(byId.get(String(active.id))!)}. It is block ${position(active.id)} of ${body.length}.`,
    onDragOver: ({ active, over }) => (over ? `${blockTypeLabel(byId.get(String(active.id))!.type)} moved to position ${position(over.id)} of ${body.length}.` : "Not over a position."),
    onDragEnd: ({ active, over }) => (over ? `Dropped ${blockTypeLabel(byId.get(String(active.id))!.type)} at position ${position(over.id)} of ${body.length}.` : "Dropped."),
    onDragCancel: ({ active }) => `Cancelled. ${blockTypeLabel(byId.get(String(active.id))!.type)} stayed at position ${position(active.id)}.`,
  };
  const onDragEnd = (event: DragEndEvent) => {
    if (event.over && event.active.id !== event.over.id) actions.onReorder(String(event.active.id), String(event.over.id));
  };
  const full = doc.blocks.length >= MAX_BLOCKS;
  const marketing = purpose === "MARKETING";
  return (
    <div className="space-y-3" data-testid="block-canvas">
      <div role="group" aria-label="Add a block" className="flex flex-wrap gap-1">
        {PALETTE.map((entry) => (
          <Button key={entry.type} type="button" variant="outline" size="xs" disabled={full} title={entry.description} onClick={() => actions.onAdd(entry.type)}>
            <Plus /> {entry.label}
          </Button>
        ))}
      </div>
      {body.length ? (
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd} accessibility={{ announcements, screenReaderInstructions: { draggable: "To reorder a block, press space to lift it, use the arrow keys to move it, press space again to drop it, or escape to cancel." } }}>
          <SortableContext items={body.map((block) => block.id)} strategy={verticalListSortingStrategy}>
            <ol className="space-y-2" aria-label="Email blocks">
              {body.map((block, index) => (
                <SortableBlock key={block.id} block={block} index={index} count={body.length} selected={selectedId === block.id} actions={actions} />
              ))}
            </ol>
          </SortableContext>
        </DndContext>
      ) : (
        <p className="rounded-xl border border-dashed p-4 text-center text-sm text-muted-foreground">Add a block to start.</p>
      )}
      {footer ? (
        <div className={cn("flex items-center gap-2 rounded-xl border border-dashed bg-muted/40 px-3 py-2", selectedId === footer.id && "border-primary")}>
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
