"use client";

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
    DndContext,
    DragOverlay,
    useSensor,
    useSensors,
    MouseSensor,
    TouchSensor,
    KeyboardSensor,
    DragStartEvent,
    DragEndEvent,
    defaultDropAnimationSideEffects,
    DropAnimation,
    useDroppable,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { createPortal } from "react-dom";
import { OpportunityType, StageDefinition } from "@/types/opportunities";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { KanbanCard } from "./kanban-card";
import type { BoardPlace } from "./board-place";
import { formatCount, formatMoneyCompact } from "@/lib/display/format";
import { findCard, NO_STAGE, type BoardCard, type BoardColumn, type OpportunityBoard } from "@/lib/opportunity-board";
import { cn } from "@/lib/utils";

/** What is left of the window under the page's header and toolbar, so that each column scrolls by itself. Also for what stands there while the board loads. */
export const BOARD_HEIGHT = "h-[calc(100dvh-var(--app-header-offset,3rem)-9rem)] min-h-96 md:in-data-[chat-button=on]:h-[calc(100dvh-var(--app-header-offset,3rem)-12rem)]";

const useBrowserLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

interface KanbanBoardProps {
    /** The type whose stages are the columns while the board loads. */
    opportunityType: OpportunityType;
    /** null: still loading. */
    board: OpportunityBoard | null;
    stageOf: (card: BoardCard) => StageDefinition | undefined;
    /** The columns whose next cards are loading, or couldn't be loaded. */
    more: Record<string, "loading" | "failed">;
    onMore: (columnId: string) => void;
    onDragEnd: (opportunityId: string, newStageId: string) => void;
    onEdit?: (opportunity: BoardCard) => void;
    /** No Edit on this type (21 Dec 2026): cards can't be dragged between stages. */
    dragDisabled?: boolean;
    /** Read out by a screen reader when more cards have come. */
    said?: string;
    /** Where the board was left, when somebody goes back to it. */
    place?: BoardPlace | null;
    onScrolled?: (change: Partial<BoardPlace>) => void;
}

export function KanbanBoard({ opportunityType, board, stageOf, more, onMore, onDragEnd, onEdit, dragDisabled = false, said = "", place = null, onScrolled }: KanbanBoardProps) {
    const [activeId, setActiveId] = useState<string | null>(null);
    const rowRef = useRef<HTMLDivElement>(null);

    const sensors = useSensors(
        useSensor(MouseSensor, {
            activationConstraint: { distance: 10 },
        }),
        useSensor(TouchSensor, {
            activationConstraint: { delay: 250, tolerance: 5 },
        }),
        // Keyboard (UI/UX plan Phase 2): focus a card, Space to pick it up, arrow keys to move,
        // Space to drop, Escape to cancel. dnd-kit announces each step to screen readers.
        useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
    );

    // An opportunity whose stage isn't one of this type's stages (a stage that no longer exists) gets its
    // own column instead of vanishing from the board. Drag it into a real stage to fix it.
    const columns = useMemo(() => board?.columns.filter((column) => column.id !== NO_STAGE || column.total > 0), [board]);
    const activeCard = useMemo(() => (activeId ? findCard(board, activeId) : undefined), [activeId, board]);

    // Back from a record: each column where it was. Before the screen is drawn, so nothing is seen to move.
    const loaded = !!board;
    useBrowserLayoutEffect(() => {
        const row = rowRef.current;
        if (!loaded || !place || !row) return;
        row.scrollLeft = place.left;
        for (const list of row.querySelectorAll<HTMLElement>("[data-column]")) list.scrollTop = place.tops[list.dataset.column!] ?? 0;
    }, [loaded, place]);

    const handleDragStart = (event: DragStartEvent) => {
        setActiveId(event.active.id as string);
    };

    const handleDragEnd = (event: DragEndEvent) => {
        const { active, over } = event;
        if (over && active.id !== over.id) {
            // Dropped on a column, or on a card: then it is that card's column.
            const column = columns?.find((item) => item.id === over.id || item.cards.some((card) => card.id === over.id));
            if (column && column.id !== NO_STAGE) onDragEnd(active.id as string, column.id);
        }
        setActiveId(null);
    };

    const dropAnimation: DropAnimation = {
        sideEffects: defaultDropAnimationSideEffects({
            styles: { active: { opacity: '0.5' } },
        }),
    };

    return (
        <DndContext
            sensors={sensors}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragCancel={() => setActiveId(null)}
        >
            <div
                ref={rowRef}
                aria-busy={!board}
                onScroll={(event) => onScrolled?.({ left: event.currentTarget.scrollLeft })}
                className={cn("flex gap-2.5 overflow-x-auto px-0.5 pb-1.5", BOARD_HEIGHT)}
            >
                {columns
                    ? columns.map((column) => (
                        <KanbanColumn
                            key={column.id}
                            column={column}
                            amountHidden={board!.amountHidden}
                            stageOf={stageOf}
                            more={more[column.id]}
                            onMore={onMore}
                            onEdit={onEdit}
                            dragDisabled={dragDisabled}
                            onScrolled={onScrolled}
                        />
                    ))
                    : (opportunityType.stages ?? []).map((stage) => <LoadingColumn key={stage.id} stage={stage} />)}
            </div>
            <p role="status" className="sr-only">{said}</p>

            {typeof window !== 'undefined' && createPortal(
                <DragOverlay dropAnimation={dropAnimation}>
                    {activeCard ? (
                        <div className="w-[292px]">
                            <KanbanCard opportunity={activeCard} stage={stageOf(activeCard)} amountHidden={board?.amountHidden} isDragging onEdit={onEdit} />
                        </div>
                    ) : null}
                </DragOverlay>,
                document.body
            )}
        </DndContext>
    );
}

const COLUMN = "flex h-full w-[292px] min-w-[292px] flex-col overflow-hidden rounded-xl border border-border bg-muted/60";

// The number and the amount of the whole stage. Both lines keep their height while they aren't known.
function ColumnHead({ name, color, total, amount }: { name: string; color: string | null | undefined; total: React.ReactNode; amount: React.ReactNode }) {
    return (
        <div className="shrink-0 border-b border-border px-3 py-2.5">
            <div className="mb-1 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                    <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color || "var(--primary)" }} />
                    <h2 className="truncate text-sm font-semibold" title={name}>{name}</h2>
                </div>
                <span className="flex h-4 shrink-0 items-center text-xs tabular-nums text-muted-foreground">{total}</span>
            </div>
            <p className="flex h-4 items-center text-xs tabular-nums text-muted-foreground">{amount}</p>
        </div>
    );
}

function LoadingColumn({ stage }: { stage: StageDefinition }) {
    return (
        <div className={COLUMN}>
            <ColumnHead name={stage.label || stage.name} color={stage.color} total={<Skeleton className="h-3 w-6" />} amount={<Skeleton className="h-3 w-14" />} />
            <div aria-hidden className="flex flex-col gap-2 p-2.5">
                {[0, 1, 2].map((item) => <Skeleton key={item} className="h-24 rounded-lg" />)}
            </div>
        </div>
    );
}

function KanbanColumn({ column, amountHidden, stageOf, more, onMore, onEdit, dragDisabled, onScrolled }: {
    column: BoardColumn;
    amountHidden: boolean;
    more?: "loading" | "failed";
} & Pick<KanbanBoardProps, "stageOf" | "onMore" | "onEdit" | "dragDisabled" | "onScrolled">) {
    const { setNodeRef } = useDroppable({
        id: column.id,
    });
    const { id, name, cards, next } = column;
    const listRef = useRef<HTMLDivElement>(null);
    const footRef = useRef<HTMLDivElement>(null);
    const latestMore = useRef(onMore);
    useEffect(() => { latestMore.current = onMore; }, [onMore]);

    // More cards come before the end of the column is reached. A new watcher after each page looks again,
    // for a page that didn't fill the column. After a failure only the button asks again.
    useEffect(() => {
        const foot = footRef.current;
        if (!next || more || !foot || typeof IntersectionObserver === "undefined") return;
        const watcher = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) latestMore.current(id);
        }, { root: listRef.current, rootMargin: "400px 0px" });
        watcher.observe(foot);
        return () => watcher.disconnect();
    }, [id, next, more]);

    // Pressed with the keyboard, the button hands the focus to the first card that comes.
    const focusAfter = useRef<string | null>(null);
    useEffect(() => {
        const at = focusAfter.current ? cards.findIndex((card) => card.id === focusAfter.current) : -1;
        if (at < 0 || !cards[at + 1]) return;
        focusAfter.current = null;
        listRef.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(cards[at + 1].id)}"]`)?.focus();
    }, [cards]);

    return (
        <section
            ref={setNodeRef}
            aria-label={`${name}, ${formatCount(column.total)} ${column.total === 1 ? "opportunity" : "opportunities"}`}
            className={COLUMN}
        >
            <ColumnHead
                name={name}
                color={id === NO_STAGE ? "var(--muted-foreground)" : column.color}
                total={formatCount(column.total)}
                amount={amountHidden ? "Value hidden" : formatMoneyCompact(column.amount ?? 0)}
            />

            <div
                ref={listRef}
                data-column={id}
                onScroll={(event) => onScrolled?.({ tops: { [id]: event.currentTarget.scrollTop } })}
                className="min-h-0 flex-1 overflow-y-auto p-2.5"
            >
                <SortableContext
                    items={cards.map((card) => card.id)}
                    strategy={verticalListSortingStrategy}
                >
                    <div className="flex flex-col gap-2">
                        {cards.map((card) => (
                            <KanbanCard key={card.id} opportunity={card} stage={stageOf(card)} amountHidden={amountHidden} onEdit={onEdit} dragDisabled={dragDisabled} />
                        ))}
                    </div>
                </SortableContext>
                {next ? (
                    <div ref={footRef} className="mt-2 flex h-9 items-center justify-between gap-2">
                        {more === "failed" ? <span className="min-w-0 truncate text-xs text-destructive">Couldn&apos;t load more</span> : null}
                        <Button
                            variant={more === "failed" ? "outline" : "ghost"}
                            size="sm"
                            // Not disabled while it loads: that would take the focus away from it.
                            aria-disabled={more === "loading"}
                            aria-description={`In ${name}`}
                            className={cn(more !== "failed" && "w-full text-muted-foreground")}
                            onClick={(event) => {
                                if (more === "loading") return;
                                focusAfter.current = event.detail === 0 ? cards.at(-1)?.id ?? null : null;
                                onMore(id);
                            }}
                        >
                            {more === "failed" ? "Try again" : more === "loading" ? "Loading…" : "Show more"}
                        </Button>
                    </div>
                ) : null}
            </div>
        </section>
    );
}
