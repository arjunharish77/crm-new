import { describe, expect, it, vi } from "vitest";
import { applyBatch, doneItems, failureCode, type BatchItem } from "@/lib/server/whatsapp/event-batch";
import type { WhatsAppEvent } from "@/lib/whatsapp/meta-events";
import { eventProblemsMessage } from "@/lib/server/whatsapp/connections";
import { purgeDue } from "@/lib/server/whatsapp/inbound";

// One webhook body: many items, sometimes for more than one WhatsApp account.
const text = (accountId: string, id: string): BatchItem => ({
  accountId,
  event: { type: "MESSAGE", numberId: "num", contact: { userId: null, phone: "+919800000001", name: null, username: null }, providerId: id, at: new Date(0), kind: "TEXT", body: id, replyTo: null, media: null },
});
type Apply = (connectionId: string, event: WhatsAppEvent) => Promise<undefined>;
const idOf = (item: BatchItem) => (item.event as { providerId: string }).providerId;
const OWN = "waba-own", SIBLING = "waba-sibling", STRANGER = "waba-of-nobody-here";
// What the workspace has connected: its own address's account, and a second account under the same Meta app.
const connectionFor = async (accountId: string) => ({ [OWN]: "connection-own", [SIBLING]: "connection-sibling" })[accountId] ?? null;

describe("a webhook body with several items", () => {
  it("works on each item by itself: one that fails doesn't hold back the ones after it", async () => {
    const applied: string[] = [];
    const items = [text(OWN, "a"), text(OWN, "bad"), text(OWN, "c"), text(OWN, "d")];
    const outcome = await applyBatch({
      accountIds: [OWN], items, connectionFor,
      apply: async (_connectionId, event) => { const id = (event as { providerId: string }).providerId; if (id === "bad") throw new Error("violates check constraint"); applied.push(id); },
    });
    expect(applied).toEqual(["a", "c", "d"]);
    expect(outcome).toEqual({ done: [0, 2, 3], failed: [{ index: 1, code: "PROCESSING_FAILED" }], skippedAccounts: [] });
  });

  it("tries only the failed item again, not the ones already done", async () => {
    const apply = vi.fn<Apply>(async () => undefined);
    const items = [text(OWN, "a"), text(OWN, "bad"), text(OWN, "c")];
    const outcome = await applyBatch({ accountIds: [OWN], items, alreadyDone: doneItems({ object: "whatsapp_business_account", _done: [0, 2] }), connectionFor, apply });
    expect(apply.mock.calls.map(([, event]) => (event as { providerId: string }).providerId)).toEqual(["bad"]);
    expect(outcome).toEqual({ done: [0, 1, 2], failed: [], skippedAccounts: [] });
    expect([doneItems(null), doneItems({ _done: "x" }), doneItems({ _done: [1, "2", -1, 2.5, 3] }), doneItems([1, 2])]).toEqual([[], [], [1, 3], []]);
  });

  it("keeps a failure's own code when it has one", () => {
    expect([failureCode(new Error("NO_CONNECTION")), failureCode(new Error("duplicate key value")), failureCode(null)]).toEqual(["NO_CONNECTION", "PROCESSING_FAILED", "PROCESSING_FAILED"]);
  });
});

describe("an event that arrives at one connection's address for another account", () => {
  it("goes to that account's own connection when the same workspace has it", async () => {
    const seen: Array<[string, string]> = [];
    const items = [text(OWN, "mine"), text(SIBLING, "sibling's")];
    const outcome = await applyBatch({ accountIds: [OWN, SIBLING], items, connectionFor, apply: async (connectionId, event) => { seen.push([connectionId, (event as { providerId: string }).providerId]); } });
    expect(seen).toEqual([["connection-own", "mine"], ["connection-sibling", "sibling's"]]);
    expect(outcome).toMatchObject({ done: [0, 1], failed: [], skippedAccounts: [] });
  });

  it("is left alone, and said to be skipped, when this workspace hasn't connected that account", async () => {
    const apply = vi.fn<Apply>(async () => undefined);
    const items = [text(STRANGER, "not ours"), text(OWN, "ours")];
    const outcome = await applyBatch({ accountIds: [STRANGER, OWN], items, connectionFor, apply });
    expect(apply.mock.calls.map(([connectionId, event]) => [connectionId, idOf({ accountId: "", event })])).toEqual([["connection-own", "ours"]]);
    expect(outcome).toEqual({ done: [0, 1], failed: [], skippedAccounts: [STRANGER] });
    // A body with nothing in it for us is still said to be someone else's.
    expect((await applyBatch({ accountIds: [STRANGER], items: [], connectionFor, apply })).skippedAccounts).toEqual([STRANGER]);
  });

  it("is tried again when it couldn't be found out whose it is: not knowing isn't \"not ours\"", async () => {
    const apply = vi.fn<Apply>(async () => undefined);
    const outcome = await applyBatch({ accountIds: [SIBLING], items: [text(SIBLING, "x")], connectionFor: async () => { throw new Error("database down"); }, apply });
    expect(apply).not.toHaveBeenCalled();
    expect(outcome).toEqual({ done: [], failed: [{ index: 0, code: "PROCESSING_FAILED" }], skippedAccounts: [] });
  });
});

describe("what the connection's health line says about Meta's events", () => {
  it("nothing when every event became a message or an update", () => {
    expect(eventProblemsMessage({ failed: 0, skipped: 0 })).toBeNull();
  });
  it("how many couldn't be read or worked on, and how many were for an account that isn't connected", () => {
    expect(eventProblemsMessage({ failed: 1, skipped: 0 })).toMatch(/^1 event from Meta in the last 7 days couldn't be read or worked on/);
    expect(eventProblemsMessage({ failed: 0, skipped: 3 })).toMatch(/^3 events in the last 7 days were for a WhatsApp account that isn't connected in this workspace/);
    expect(eventProblemsMessage({ failed: 2, skipped: 1 })).toMatch(/2 events from Meta .* 1 event in the last 7 days was for/);
  });
});

it("clears old events at most once an hour, not on every five-second run of the worker", () => {
  const start = Date.UTC(2026, 11, 24, 10);
  expect(purgeDue(start)).toBe(true);
  expect([purgeDue(start + 5_000), purgeDue(start + 59 * 60_000)]).toEqual([false, false]);
  expect(purgeDue(start + 60 * 60_000)).toBe(true);
  expect(purgeDue(start + 60 * 60_000 + 5_000)).toBe(false);
});
