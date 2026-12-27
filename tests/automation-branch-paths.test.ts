import { describe, expect, it } from "vitest";
import { automationNextEdges } from "@/lib/repositories/automations-postgres";

// Which path a run takes after a condition, also when somebody removed a path in the builder.
const edge = (target: string, label?: string) => ({ source: "c", target, label });
const condition = { type: "condition", field: "source", operator: "equals", value: "WEBSITE" };
const next = (edges: any[], record: Record<string, unknown>, node: Record<string, unknown> = condition, key?: string) => automationNextEdges(edges, "c", record, node, key).map((item) => item.target);

describe("the path after a condition", () => {
  it("a split variant whose name was typed with a space keeps its path", () => {
    const node = { type: "split_test", splits: [{ label: "Short text ", percentage: 100 }, { label: "Long text", percentage: 0 }] };
    expect(next([edge("short", "Short text"), edge("long", "Long text")], {}, node, "key")).toEqual(["short"]);
    expect(next([edge("short", "Short text "), edge("long", "Long text")], {}, node, "key")).toEqual(["short"]);
  });
  it("follows Yes or No", () => {
    const edges = [edge("y", "Yes"), edge("n", "No")];
    expect(next(edges, { source: "WEBSITE" })).toEqual(["y"]);
    expect(next(edges, { source: "IMPORT" })).toEqual(["n"]);
  });
  it("ends the run when the path was removed, instead of taking the other one", () => {
    expect(next([edge("y", "Yes")], { source: "IMPORT" })).toEqual([]);
    expect(next([edge("n", "No")], { source: "WEBSITE" })).toEqual([]);
    expect(next([edge("y", "true"), edge("n", "false")], { source: "IMPORT" })).toEqual(["n"]);
  });
  it("still follows a path without a name, as automations made elsewhere have", () => {
    expect(next([edge("a")], { source: "IMPORT" })).toEqual(["a"]);
    expect(next([edge("a"), edge("y", "Yes")], { source: "IMPORT" })).toEqual(["a"]);
  });
  it("multi if/else: a removed Else doesn't fall into If 1", () => {
    const node = { ...condition, type: "multi_if_else", branches: [{ field: "source", operator: "equals", value: "IMPORT" }] };
    const edges = [edge("one", "If 1"), edge("two", "Else If 1")];
    expect(next(edges, { source: "WEBSITE" }, node)).toEqual(["one"]);
    expect(next(edges, { source: "IMPORT" }, node)).toEqual(["two"]);
    expect(next(edges, { source: "FORM" }, node)).toEqual([]);
    expect(next([...edges, edge("else", "Else")], { source: "FORM" }, node)).toEqual(["else"]);
  });
  it("a split test never sends one person down every variant", () => {
    const only = (label: string) => ({ type: "split_test", splits: [{ label, percentage: 100 }, { label: "Other", percentage: 0 }] });
    const edges = [edge("a", "Variant A"), edge("b", "Other")];
    expect(next(edges, { id: "r" }, only("Variant A"), "key")).toEqual(["a"]);
    // Renamed after the path was drawn.
    expect(next(edges, { id: "r" }, only("Short text"), "key")).toEqual(["a"]);
    // Its path was removed.
    expect(next([edge("b", "Other")], { id: "r" }, only("Variant A"), "key")).toEqual([]);
  });
});
