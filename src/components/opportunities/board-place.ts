import { sinceWentBack } from "@/lib/went-back";

// Where the board was left: how many cards each column showed, and how far it was scrolled. Going back from a record
// shows the same place again (like use-list-url.ts for lists). Only the last board, and only right after Back or Forward.
export type BoardPlace = { left: number; tops: Record<string, number>; shown: Record<string, number> };

const BACK_MS = 5000;
let last: ({ query: string } & BoardPlace) | null = null;

export function rememberBoardPlace(query: string, change: Partial<BoardPlace>) {
    const now = last?.query === query ? last : { query, left: 0, tops: {}, shown: {} };
    last = { ...now, ...change, tops: { ...now.tops, ...change.tops } };
}

export function boardPlaceToGoBackTo(query: string, sinceBack = sinceWentBack()): BoardPlace | null {
    return last?.query === query && sinceBack < BACK_MS ? last : null;
}
