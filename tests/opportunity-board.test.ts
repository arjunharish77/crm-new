import { readFileSync } from "node:fs";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("next/link", () => ({ default: ({ children, prefetch }: { children: ReactNode; prefetch?: boolean }) => createElement("a", { "data-prefetch": String(prefetch) }, children) }));

import { KanbanBoard } from "@/components/opportunities/kanban-board";
import { addCards, boardOrder, cardsShown, moveCard, NO_STAGE, type BoardCard, type OpportunityBoard } from "@/lib/opportunity-board";

// FE-21 (audit of January 2027): each column of the board holds its first cards, and its number and amount are the whole stage's.
const read = (path: string) => readFileSync(path, "utf8");
const card = (id: string, over: Partial<BoardCard> = {}): BoardCard => ({
  id, title: `Deal ${id}`, amount: "100.10", stageId: "new", opportunityTypeId: "type", leadName: null, ownerName: null, priority: "MEDIUM",
  expectedCloseDate: null, stageSince: "2027-01-01T00:00:00.000Z", createdAt: `2027-01-01T10:${id.padStart(2, "0")}:00.000Z`, ...over,
});
const board = (): OpportunityBoard => ({
  amountHidden: false,
  columns: [
    { id: "new", name: "New", color: null, total: 300, amount: 30030, cards: [card("9"), card("5")], next: "place" },
    { id: "won", name: "Won", color: null, total: 1, amount: 0.2, cards: [card("7", { stageId: "won", amount: "0.20" })], next: null },
    { id: NO_STAGE, name: "No matching stage", color: null, total: 1, amount: 5, cards: [card("1", { stageId: "gone", amount: 5 })], next: null },
  ],
});
const column = (of: OpportunityBoard, id: string) => of.columns.find((item) => item.id === id)!;
const ids = (of: OpportunityBoard, id: string) => column(of, id).cards.map((item) => item.id);

describe("a card that moves", () => {
  it("changes the number and the amount of both columns at once, and comes back exactly", () => {
    const moved = moveCard(board(), "5", "won", { stageId: "won", stageSince: "2027-01-02T00:00:00.000Z" }, null);
    expect([column(moved, "new").total, column(moved, "new").amount, column(moved, "won").total, column(moved, "won").amount]).toEqual([299, 29929.9, 2, 100.3]);
    expect([ids(moved, "new"), ids(moved, "won")]).toEqual([["9"], ["7", "5"]]);
    expect(column(moved, "won").cards[1]).toMatchObject({ stageId: "won", stageSince: "2027-01-02T00:00:00.000Z" });
    expect(moveCard(moved, "5", "new", { stageId: "new", stageSince: "2027-01-01T00:00:00.000Z" }, null)).toEqual(board());
  });

  it("can come back to a stage that no longer exists", () => {
    const moved = moveCard(board(), "1", "new", { stageId: "new", stageSince: null }, null);
    expect(column(moved, NO_STAGE)).toMatchObject({ total: 0, amount: 0, cards: [] });
    expect(moveCard(moved, "1", NO_STAGE, { stageId: "gone", stageSince: "2027-01-01T00:00:00.000Z" }, null)).toEqual(board());
  });

  it("stands where the list would put it, and after the loaded cards when its place isn't loaded yet", () => {
    const order = (sort: Parameters<typeof boardOrder>[0], ...cards: BoardCard[]) => [...cards].sort(boardOrder(sort)).map((item) => item.id);
    expect(order(null, card("1"), card("3"), card("2"))).toEqual(["3", "2", "1"]);
    expect(order({ id: "amount", desc: false }, card("1", { amount: null }), card("2", { amount: "90" }), card("3", { amount: "100" }))).toEqual(["2", "3", "1"]);
    expect(order({ id: "amount", desc: true }, card("1", { amount: null }), card("2", { amount: "90" }), card("3", { amount: "100" }))).toEqual(["3", "2", "1"]);
    expect(order({ id: "priority", desc: true }, card("1", { priority: "LOW" }), card("2", { priority: "HIGH" }), card("3"))).toEqual(["2", "3", "1"]);
    expect(ids(moveCard(board(), "1", "new", { stageId: "new", stageSince: null }, null), "new")).toEqual(["9", "5", "1"]);
  });

  it("shows no amount where the amount is hidden", () => {
    const hidden = board();
    hidden.amountHidden = true;
    for (const item of hidden.columns) { item.amount = null; item.cards = item.cards.map((each) => ({ ...each, amount: null })); }
    const moved = moveCard(hidden, "5", "won", { stageId: "won", stageSince: null }, null);
    expect(moved.columns.map((item) => item.amount)).toEqual([null, null, null]);
    expect(column(moved, "won").total).toBe(2);
  });

  it("isn't counted when it isn't on the board, or is there already", () => {
    expect(moveCard(board(), "unknown", "won", { stageId: "won", stageSince: null }, null)).toEqual(board());
    expect(moveCard(board(), "5", "new", { stageId: "new", stageSince: null }, null)).toEqual(board());
    expect(moveCard(board(), "5", "elsewhere", { stageId: "elsewhere", stageSince: null }, null)).toEqual(board());
  });
});

describe("the next cards of a column", () => {
  it("go under the others, no card twice, also not one that was moved meanwhile", () => {
    const next = addCards(board(), "new", "place", { cards: [card("5"), card("7"), card("4")], next: "further" });
    expect(ids(next, "new")).toEqual(["9", "5", "4"]);
    expect(ids(next, "won")).toEqual(["7"]);
    expect(column(next, "new")).toMatchObject({ total: 300, next: "further" });
  });
  it("are left out when the board was loaded again since they were asked for", () => {
    expect(addCards(board(), "new", "an older place", { cards: [card("4")], next: null })).toEqual(board());
  });
  it("a board that is loaded again asks for as many as are shown", () => {
    const long = board();
    long.columns[0].cards = Array.from({ length: 60 }, (_, index) => card(String(index)));
    expect(cardsShown(long)).toEqual({ new: 60 });
    expect(cardsShown(board())).toEqual({});
  });
});

describe("the board on the screen", () => {
  const stage = (id: string, name: string) => ({ id, tenantId: "t", opportunityTypeId: "type", name, label: name, order: 1, probability: 0, isClosed: false, isWon: false });
  const type = { id: "type", tenantId: "t", name: "Admissions", order: 1, isActive: true, stages: [stage("new", "New"), stage("won", "Won")] };
  const draw = (of: OpportunityBoard | null, more: Record<string, "loading" | "failed"> = {}) =>
    renderToStaticMarkup(createElement(KanbanBoard, { opportunityType: type, board: of, stageOf: () => undefined, more, onMore: () => undefined, onDragEnd: () => undefined }));

  it("heads each column with the whole stage's number and amount, not with those of the loaded cards", () => {
    const html = draw(board());
    expect(html).toContain(">300<");
    expect(html).toContain("₹30,030");
    expect(html).toContain("New, 300 opportunities");
    expect(html).not.toContain("₹200");
  });
  it("has a real button for more, only where there are more, and a way to try again", () => {
    expect(draw(board()).match(/Show more/g)).toHaveLength(1);
    expect(draw(board(), { new: "loading" })).toContain("Loading");
    expect(draw(board(), { new: "failed" })).toContain("Try again");
  });
  it("shows the column without a stage only when something is in it", () => {
    expect(draw(board())).toContain("No matching stage");
    const none = board();
    none.columns[2] = { ...none.columns[2], total: 0, amount: 0, cards: [] };
    expect(draw(none)).not.toContain("No matching stage");
  });
  it("shows no amount at all where it is hidden", () => {
    const hidden = board();
    hidden.amountHidden = true;
    for (const item of hidden.columns) { item.amount = null; item.cards = item.cards.map((each) => ({ ...each, amount: null })); }
    expect(draw(hidden)).not.toContain("₹");
    expect(draw(hidden)).toContain("Hidden");
  });
  it("shows the stages at once while it loads, without a number that isn't known yet", () => {
    const html = draw(null);
    expect(html).toContain("New");
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toMatch(/>0</);
  });
  it("can be scrolled by finger on a card, and its links load nothing by themselves", () => {
    const html = draw(board());
    expect(html).not.toContain("touch-none");
    expect(html).toContain('data-prefetch="false"');
    expect(html).not.toContain('data-prefetch="undefined"');
  });
});

describe("the opportunities page", () => {
  const page = read("src/app/dashboard/opportunities/page.tsx");
  it("no longer loads 500 opportunities, nor says that the board is cut", () => {
    expect(page).not.toContain('"500"');
    expect(page).not.toContain("The board shows the first");
  });
});
