import { addMoney } from "@/lib/money-sum";

// The opportunity board (FE-21, audit of January 2027): each stage's column holds its first cards, and more as somebody
// scrolls. Its number and its amount are the whole stage's, from the server. Pure, shared by the server and the screen.

/** Cards per column at first, and per "more". */
export const BOARD_PAGE = 25;
/** The most cards a column gets back when the board is loaded again. */
export const BOARD_MOST = 500;
/** The column of opportunities whose stage isn't one of this type's stages (any more). */
export const NO_STAGE = "none";

/** What a card shows, and what moving and ordering it needs; nothing else is sent. */
export type BoardCard = {
  id: string;
  title: string | null;
  amount: number | string | null;
  stageId: string | null;
  opportunityTypeId: string;
  leadName: string | null;
  ownerName: string | null;
  priority: string | null;
  expectedCloseDate: string | null;
  stageSince: string | null;
  createdAt: string;
};
/** `next`: the place to go on from, as the server gave it; null when every card is loaded. `amount`: null when hidden. */
export type BoardColumn = { id: string; name: string; color: string | null; total: number; amount: number | null; cards: BoardCard[]; next: string | null };
export type OpportunityBoard = { amountHidden: boolean; columns: BoardColumn[] };
export type BoardSort = { id: string; desc: boolean } | null;

const PRIORITY: Record<string, number> = { HIGH: 3, MEDIUM: 2, LOW: 1 };
const moment = (value: string | null) => (value ? Date.parse(value) : null);
const amountOf = (card: BoardCard) => Number(card.amount) || 0;

function valueOf(card: BoardCard, sort: string | undefined): string | number | null {
  if (sort === "title") return card.title?.toLowerCase() ?? null;
  if (sort === "amount") return card.amount === null ? null : Number(card.amount);
  if (sort === "priority") return PRIORITY[card.priority?.toUpperCase() ?? ""] ?? 0;
  if (sort === "owner") return card.ownerName?.toLowerCase() ?? null;
  if (sort === "expectedCloseDate") return moment(card.expectedCloseDate);
  return null; // In one column the stage is the same; anything else is the usual order, newest first.
}

/** The list's own order (opportunityOrderBy), for a card that is moved on the screen. */
export const boardOrder = (sort: BoardSort) => (a: BoardCard, b: BoardCard): number => {
  const x = valueOf(a, sort?.id), y = valueOf(b, sort?.id);
  if (x !== y) {
    if (x === null) return 1;
    if (y === null) return -1;
    const by = typeof x === "string" ? x.localeCompare(String(y)) : x - Number(y);
    if (by) return sort!.desc ? -by : by;
  }
  return Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id < b.id ? 1 : -1);
};

const columnOf = (board: OpportunityBoard, cardId: string) => board.columns.find((column) => column.cards.some((card) => card.id === cardId));
export const findCard = (board: OpportunityBoard | null, cardId: string): BoardCard | undefined => board?.columns.flatMap((column) => column.cards).find((card) => card.id === cardId);

/**
 * The card in another column, at its place in the order (after the loaded cards when that place isn't loaded yet), with
 * both columns' numbers and amounts. Moving it back with its old stage gives the board from before.
 */
export function moveCard(board: OpportunityBoard, cardId: string, to: string, placed: Pick<BoardCard, "stageId" | "stageSince">, sort: BoardSort): OpportunityBoard {
  const from = columnOf(board, cardId);
  if (!from || from.id === to || !board.columns.some((column) => column.id === to)) return board;
  const card = { ...from.cards.find((item) => item.id === cardId)!, ...placed };
  const order = boardOrder(sort);
  return {
    ...board,
    columns: board.columns.map((column) => {
      const by = column === from ? -1 : column.id === to ? 1 : 0;
      if (!by) return column;
      const rest = column.cards.filter((item) => item.id !== cardId);
      const before = rest.findIndex((item) => order(card, item) < 0);
      const at = before < 0 ? rest.length : before;
      return {
        ...column,
        total: column.total + by,
        amount: column.amount === null ? null : addMoney(column.amount, by * amountOf(card)),
        cards: by < 0 ? rest : [...rest.slice(0, at), card, ...rest.slice(at)],
      };
    }),
  };
}

/** The next cards under a column's others. Left out: an answer to an older question, and a card that stands in another column by now. */
export function addCards(board: OpportunityBoard, columnId: string, after: string, page: Pick<BoardColumn, "cards" | "next">): OpportunityBoard {
  const elsewhere = new Set(board.columns.filter((column) => column.id !== columnId).flatMap((column) => column.cards.map((card) => card.id)));
  const cards = page.cards.filter((card) => !elsewhere.has(card.id));
  const ids = new Set(cards.map((card) => card.id));
  return {
    ...board,
    columns: board.columns.map((column) => (column.id === columnId && column.next === after
      // One that was moved here ahead of its place goes to its place.
      ? { ...column, next: page.next, cards: [...column.cards.filter((card) => !ids.has(card.id)), ...cards] }
      : column)),
  };
}

/** How many cards each long column shows, so that loading the board again keeps them, and the place somebody scrolled to. */
export function cardsShown(board: OpportunityBoard): Record<string, number> {
  return Object.fromEntries(board.columns.filter((column) => column.cards.length > BOARD_PAGE).map((column) => [column.id, Math.min(BOARD_MOST, column.cards.length)]));
}
