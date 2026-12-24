import type { WhatsAppEvent } from "@/lib/whatsapp/meta-events";

// One webhook body can carry many messages and delivery updates, for more than one WhatsApp account.
// Each item is worked on by itself: one that fails doesn't hold back the others, and is the only one
// tried again. An item for another account of the same workspace goes to that account's connection (a
// Meta app has one webhook address, whichever account the event is for); an item for an account this
// workspace hasn't connected is left alone and said so, never passed to another workspace.

export type BatchItem = { accountId: string; event: WhatsAppEvent };
export type BatchOutcome = {
  /** Positions of the items that need no more work: applied now or earlier, or not this workspace's. */
  done: number[];
  /** Items that failed this time, with a code for the log and the connection's health line. */
  failed: Array<{ index: number; code: string }>;
  /** Account ids in the body that no active connection of this workspace has. */
  skippedAccounts: string[];
};

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const failureCode = (error: unknown): string => {
  const message = String((error as Error | null)?.message ?? "");
  return CODE.test(message) ? message : "PROCESSING_FAILED";
};

/** The positions an earlier attempt finished, kept with the stored body. */
export function doneItems(payload: unknown): number[] {
  const done = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as { _done?: unknown })._done : null;
  return Array.isArray(done) ? done.filter((value): value is number => Number.isInteger(value) && value >= 0) : [];
}

export async function applyBatch(input: {
  accountIds: string[];
  items: BatchItem[];
  alreadyDone?: Iterable<number>;
  /** The active connection of this workspace for an account id; null when it has none. */
  connectionFor: (accountId: string) => Promise<string | null>;
  apply: (connectionId: string, event: WhatsAppEvent) => Promise<unknown>;
}): Promise<BatchOutcome> {
  const earlier = new Set(input.alreadyDone ?? []);
  const routes = new Map<string, string | null>();
  const unroutable = new Set<string>();
  for (const accountId of new Set([...input.accountIds, ...input.items.map((item) => item.accountId)])) {
    try { routes.set(accountId, await input.connectionFor(accountId)); } catch { unroutable.add(accountId); }
  }
  const outcome: BatchOutcome = { done: [], failed: [], skippedAccounts: [...routes].filter(([, connectionId]) => !connectionId).map(([accountId]) => accountId) };
  for (const [index, item] of input.items.entries()) {
    if (earlier.has(index)) { outcome.done.push(index); continue; }
    // Not knowing whose it is isn't the same as "not ours": it is tried again.
    if (unroutable.has(item.accountId)) { outcome.failed.push({ index, code: "PROCESSING_FAILED" }); continue; }
    const connectionId = routes.get(item.accountId);
    if (!connectionId) { outcome.done.push(index); continue; }
    try {
      await input.apply(connectionId, item.event);
      outcome.done.push(index);
    } catch (error) {
      outcome.failed.push({ index, code: failureCode(error) });
    }
  }
  return outcome;
}
