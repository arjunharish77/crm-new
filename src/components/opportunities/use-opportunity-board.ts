"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { isAbortError, useAbortableRequest } from "@/hooks/use-abortable-request";
import { apiFetch } from "@/lib/api";
import { formatCount } from "@/lib/display/format";
import { listErrorMessage } from "@/lib/error-utils";
import { keep, keptUnchanged, moment } from "@/lib/own-changes";
import { addCards, cardsShown, moveCard, type BoardColumn, type BoardSort, type OpportunityBoard } from "@/lib/opportunity-board";
import { boardPlaceToGoBackTo, rememberBoardPlace, type BoardPlace } from "./board-place";

type Held = { query: string; board: OpportunityBoard; place: BoardPlace | null };
export type MoreState = Record<string, "loading" | "failed">;

/**
 * The cards of the opportunity board. `query`: the type, search, filters and order as the address of
 * /api/opportunities/board takes them; null while there is nothing to ask yet.
 */
export function useOpportunityBoard(query: string | null, sort: BoardSort) {
    const nextSignal = useAbortableRequest();
    // The ref is what the next step works on (two things can happen before the screen is drawn again); the state is what is drawn.
    const held = useRef<Held | null>(null);
    const [drawn, setDrawn] = useState<Held | null>(null);
    const [failure, setFailure] = useState<{ query: string; message: string } | null>(null);
    const [more, setMore] = useState<MoreState>({});
    const [said, setSaid] = useState("");
    // Which place of a column is being asked for, so that one place isn't asked for twice.
    const asking = useRef<Record<string, string>>({});
    const moves = useRef({ count: 0, saving: 0, reload: false });
    // When the board that is held was asked for, or last changed here and saved.
    const askedAt = useRef(0);

    const put = useCallback((next: Held) => {
        held.current = next;
        setDrawn(next);
        rememberBoardPlace(next.query, { shown: cardsShown(next.board) });
        keep("board", next.query, next.board, askedAt.current);
    }, []);

    /** Loads the board. One that is on the screen already stays there, with as many cards as it shows. */
    const reload = useCallback(async () => {
        const signal = nextSignal();
        if (!query) return;
        setFailure(null);
        // Back on the board: as it was at once, and asked again behind it (FE-06).
        if (held.current?.query !== query) {
            const before = keptUnchanged<OpportunityBoard>("board", query, (board) => board.columns.flatMap((column) => column.cards));
            if (before) put({ query, board: before, place: boardPlaceToGoBackTo(query) });
        }
        const kept = held.current?.query === query ? held.current : null;
        const place = kept ? null : boardPlaceToGoBackTo(query);
        const shown = kept ? cardsShown(kept.board) : place?.shown ?? {};
        const address = `/opportunities/board?${query}${Object.keys(shown).length ? `&shown=${encodeURIComponent(JSON.stringify(shown))}` : ""}`;
        try {
            for (;;) {
                const before = moves.current.count;
                const asked = moment();
                const board = await apiFetch<OpportunityBoard>(address, { signal });
                if (signal.aborted) return;
                // A card was moved meanwhile: this answer may still have it in its old stage.
                if (moves.current.saving) { moves.current.reload = true; return; }
                if (moves.current.count !== before) continue;
                asking.current = {};
                askedAt.current = asked;
                setMore({});
                put({ query, board, place });
                return;
            }
        } catch (error) {
            if (isAbortError(error) || signal.aborted) return;
            const message = listErrorMessage(error, "The board couldn't be loaded.");
            if (held.current?.query === query) toast.error(message);
            else setFailure({ query, message });
        }
    }, [query, nextSignal, put]);
    useEffect(() => { void reload(); }, [reload]);
    const latestReload = useRef(reload);
    useEffect(() => { latestReload.current = reload; }, [reload]);

    /** The next cards of one column. */
    const loadMore = useCallback(async (columnId: string) => {
        const from = held.current;
        const column = from?.board.columns.find((item) => item.id === columnId);
        const after = column?.next;
        if (!from || !column || !after || asking.current[columnId] === after) return;
        asking.current[columnId] = after;
        setMore((current) => ({ ...current, [columnId]: "loading" }));
        // Still the same question: not another search, and not loaded again with another place.
        const stillAsked = () => held.current?.query === from.query && asking.current[columnId] === after;
        const settle = (state?: "failed") => {
            delete asking.current[columnId];
            setMore((current) => {
                const others = { ...current };
                delete others[columnId];
                return state ? { ...others, [columnId]: state } : others;
            });
        };
        try {
            const page = await apiFetch<Pick<BoardColumn, "cards" | "next">>(`/opportunities/board?${from.query}&stage=${encodeURIComponent(columnId)}&after=${encodeURIComponent(after)}`);
            if (!stillAsked()) return;
            settle();
            const board = addCards(held.current!.board, columnId, after, page);
            put({ ...held.current!, board });
            const now = board.columns.find((item) => item.id === columnId)!;
            setSaid(`Showing ${formatCount(now.cards.length)} of ${formatCount(now.total)} in ${now.name}`);
        } catch {
            if (!stillAsked()) return;
            settle("failed");
            setSaid(`More opportunities in ${column.name} couldn't be loaded`);
        }
    }, [put]);

    /**
     * Shows the card in another stage at once, with both stages' numbers and amounts, and saves it. When `save` is
     * refused the card, the numbers and the amounts go back, and the refusal is passed on.
     */
    const move = useCallback(async (cardId: string, stageId: string, save: () => Promise<unknown>) => {
        const before = held.current;
        const from = before?.board.columns.find((column) => column.cards.some((card) => card.id === cardId));
        const card = from?.cards.find((item) => item.id === cardId);
        moves.current.count += 1;
        moves.current.saving += 1;
        if (before && card) put({ ...before, board: moveCard(before.board, cardId, stageId, { stageId, stageSince: new Date().toISOString() }, sort) });
        try {
            await save();
            askedAt.current = moment();
            if (held.current) keep("board", held.current.query, held.current.board, askedAt.current);
        } catch (error) {
            const now = held.current;
            const there = now?.board.columns.find((column) => column.id === stageId)?.cards.some((item) => item.id === cardId);
            if (now && from && card && there && now.query === before?.query) put({ ...now, board: moveCard(now.board, cardId, from.id, { stageId: card.stageId, stageSince: card.stageSince }, sort) });
            else moves.current.reload = true; // Moved on, or another search by now.
            throw error;
        } finally {
            moves.current.saving -= 1;
            if (!moves.current.saving && moves.current.reload) {
                moves.current.reload = false;
                void latestReload.current();
            }
        }
    }, [put, sort]);

    const current = drawn && drawn.query === query ? drawn : null;
    return {
        /** null: not loaded yet. Never the cards of another search. */
        board: current?.board ?? null,
        place: current?.place ?? null,
        error: !current && failure?.query === query ? failure.message : null,
        more, said, reload, loadMore, move,
    };
}
