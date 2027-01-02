import { beforeEach, describe, expect, it, vi } from "vitest";

// The tests have no browser, so React's hooks are stood in for: values by their place, effects after each drawing.
const react = vi.hoisted(() => {
  const same = (a?: unknown[], b?: unknown[]) => !!a && !!b && a.length === b.length && a.every((item, index) => Object.is(item, b[index]));
  const state = { cells: [] as any[], at: 0, effects: [] as Array<() => void> };
  const cell = (make: () => any) => (state.cells[state.at] ??= make(), state.cells[state.at++]);
  return {
    state,
    useRef: (value: unknown) => cell(() => ({ current: value })),
    useState: (value: unknown) => {
      const own = cell(() => { const made: any = { value }; made.set = (next: any) => { made.value = typeof next === "function" ? next(made.value) : next; }; return made; });
      return [own.value, own.set];
    },
    useCallback: (run: unknown, deps: unknown[]) => { const own = cell(() => ({})); if (!same(own.deps, deps)) Object.assign(own, { run, deps }); return own.run; },
    useEffect: (run: () => void, deps: unknown[]) => { const own = cell(() => ({})); if (!same(own.deps, deps)) { own.deps = deps; state.effects.push(run); } },
  };
});
const apiFetch = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("react", () => react);
vi.mock("sonner", () => ({ toast }));
vi.mock("@/lib/api", () => ({ apiFetch }));

import { boardPlaceToGoBackTo, rememberBoardPlace } from "@/components/opportunities/board-place";
import { useOpportunityBoard } from "@/components/opportunities/use-opportunity-board";
import type { BoardCard, OpportunityBoard } from "@/lib/opportunity-board";

// FE-21 (audit of January 2027): moving, scrolling on and loading again can overlap; the numbers must stay right.
const card = (id: string, stageId: string): BoardCard => ({ id, title: id, amount: 10, stageId, opportunityTypeId: "t", leadName: null, ownerName: null, priority: null, expectedCloseDate: null, stageSince: "2027-01-01T00:00:00.000Z", createdAt: "2027-01-01T00:00:00.000Z" });
const board = (a: string[], b: string[], next: string | null = null): OpportunityBoard => ({
  amountHidden: false,
  columns: [{ id: "a", name: "A", color: null, total: 40, amount: 400, cards: a.map((id) => card(id, "a")), next }, { id: "b", name: "B", color: null, total: 1, amount: 10, cards: b.map((id) => card(id, "b")), next: null }],
});
const draw = (query: string | null = "type=t") => {
  react.state.at = 0;
  // eslint-disable-next-line react-hooks/rules-of-hooks -- React is stood in for, above.
  const drawn = useOpportunityBoard(query, null);
  react.state.effects.splice(0).forEach((run) => run());
  return drawn;
};
const settle = () => new Promise((done) => setTimeout(done));
const later = <T,>() => { let give!: (value: T) => void, refuse!: (error: Error) => void; const promise = new Promise<T>((yes, no) => { give = yes; refuse = no; }); return { promise, give, refuse }; };
const numbers = (of: OpportunityBoard | null) => of?.columns.map((column) => [column.total, column.amount, column.cards.map((item) => item.id).join()]);
const open = async (first: OpportunityBoard) => { apiFetch.mockResolvedValueOnce(first); draw(); await settle(); return draw(); };

beforeEach(() => { react.state.cells = []; react.state.effects = []; apiFetch.mockReset(); toast.error.mockReset(); });

describe("the board's cards", () => {
  it("a refused move puts the card, the numbers and the amounts back, and tells", async () => {
    const shown = await open(board(["x"], ["y"]));
    const saving = later<void>();
    const moved = shown.move("x", "b", () => saving.promise);
    expect(numbers(draw().board)).toEqual([[39, 390, ""], [2, 20, "y,x"]]);
    saving.refuse(new Error("Not allowed"));
    await expect(moved).rejects.toThrow("Not allowed");
    expect(numbers(draw().board)).toEqual([[40, 400, "x"], [1, 10, "y"]]);
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it("an answer from before a move doesn't put the card back in its old stage: the board is asked again once it is saved", async () => {
    const shown = await open(board(["x"], []));
    const old = later<OpportunityBoard>(), saving = later<void>();
    apiFetch.mockReturnValueOnce(old.promise).mockResolvedValueOnce(board([], ["x"]));
    void shown.reload();
    const moved = shown.move("x", "b", () => saving.promise);
    old.give(board(["x"], []));
    await settle();
    expect(draw().board!.columns[1].cards.map((item) => item.id)).toEqual(["x"]);
    saving.give();
    await moved;
    await settle();
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(draw().board!.columns[1].cards.map((item) => item.id)).toEqual(["x"]);
  });

  it("the same place is asked for once; a failure can be tried again", async () => {
    const shown = await open(board(["x"], [], "place"));
    const page = later<unknown>();
    apiFetch.mockReturnValueOnce(page.promise);
    void shown.loadMore("a"); void shown.loadMore("a");
    expect(apiFetch).toHaveBeenCalledTimes(2);
    expect(draw().more).toEqual({ a: "loading" });
    page.refuse(new Error("offline"));
    await settle();
    expect(draw().more).toEqual({ a: "failed" });
    apiFetch.mockResolvedValueOnce({ cards: [card("z", "a")], next: null });
    await shown.loadMore("a");
    expect([draw().more, draw().said, draw().board!.columns[0].cards.map((item) => item.id)]).toEqual([{}, "Showing 2 of 40 in A", ["x", "z"]]);
  });

  it("loads again with as many cards as are shown, and keeps them when that fails", async () => {
    const many = Array.from({ length: 30 }, (_, index) => `c${index}`);
    const shown = await open(board(many, []));
    apiFetch.mockRejectedValueOnce(new Error("offline"));
    await shown.reload();
    expect(decodeURIComponent(apiFetch.mock.calls[1][0])).toContain('&shown={"a":30}');
    expect([draw().board!.columns[0].cards.length, draw().error, toast.error.mock.calls.length]).toEqual([30, null, 1]);
  });

  it("never shows the cards of another search, and says when a first load failed", async () => {
    await open(board(["x"], []));
    apiFetch.mockRejectedValueOnce(new Error("offline"));
    expect(draw("type=t&q=other").board).toBeNull();
    await settle();
    expect(draw("type=t&q=other")).toMatchObject({ board: null, error: expect.any(String) });
  });
});

it("the place on the board comes back only right after Back, for the same search", () => {
  rememberBoardPlace("one", { left: 300 });
  rememberBoardPlace("one", { tops: { a: 900 }, shown: { a: 50 } });
  rememberBoardPlace("one", { tops: { b: 20 } });
  expect(boardPlaceToGoBackTo("one", 100)).toMatchObject({ left: 300, tops: { a: 900, b: 20 }, shown: { a: 50 } });
  expect(boardPlaceToGoBackTo("one", 60_000)).toBeNull();
  expect(boardPlaceToGoBackTo("two", 100)).toBeNull();
});
