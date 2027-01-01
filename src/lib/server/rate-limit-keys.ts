import { sha256Hex } from "@comm/contracts/recipient-hash";
import { checkRateLimit, connectionFromRequest, hasMark, peekRateLimit, setMark } from "@/lib/server/rate-limit";

// What an id, token or other text out of a request may become in the key of a counter (ATK-04, audit of January 2027).
// Each new key takes memory in the Redis that the job queues live in, so a stranger mustn't be able to make one for
// every text they think of. tests/rate-limit-key-source.test.ts holds the code to this.

// Ids that showed they are real: the sender proved itself with a key, a signature or a token. Kept in this process, and a
// week in Redis, so that a restart doesn't put a real sender among the strangers of its connection. Only a proof writes it.
const MOST_KNOWN = 5_000, KNOWN_SECONDS = 7 * 86_400;
const known = new Set<string>();
const markOf = (own: string) => `known-sender:${sha256Hex(own)}`;
const remember = (own: string) => {
  // The one that came first goes; it is known again after its next request.
  if (known.size >= MOST_KNOWN) known.delete(known.values().next().value!);
  known.add(own);
};

/**
 * The two counters of a request that names a connector, source or connection in its address. `key`, the id's own, is
 * only for senders that proved themselves. `refusedKey` is for the others and counts by connection: for an id that
 * proved itself before, apart from the rest, so that one broken connection of a provider doesn't hold up its others.
 */
async function senderCounter(area: string, id: string, request: Request) {
  const own = `${area}:${id}`, connection = connectionFromRequest(request);
  if (!known.has(own) && (await hasMark(markOf(own)))) remember(own);
  const isKnown = known.has(own);
  return {
    key: own, isKnown, refusedKey: `${isKnown ? own : area}:refused:${connection}`,
    proven: async () => {
      if (known.has(own)) return;
      remember(own);
      await setMark(markOf(own), KNOWN_SECONDS);
    },
  };
}

export type WebhookGate = {
  /** Set when this request is one too many: answer 429 with it, before anything is read or looked up. */
  retryAfter: number | null;
  /** The sender proved itself: counts one for the connector. */
  accepted: () => Promise<void>;
  /** Wrong or no proof, or not something a sender of this kind sends: counts one for the connection. Hands the answer back. */
  refused: <T>(answer: T) => Promise<T>;
};

/**
 * The limits of an address that other companies' servers call (ATK-09, audit of January 2027), per minute. What was
 * refused counts for the connection it came from, what was accepted for the connector. So a stranger who knows a
 * connector's address can't use up the limit that its real sender needs. A fault of ours counts as neither.
 */
export async function webhookGate(area: string, id: string, request: Request, limits: { accepted: number | null; refused: number }): Promise<WebhookGate> {
  const sender = await senderCounter(area, id, request), windowSeconds = 60;
  const counts = await Promise.all([
    peekRateLimit({ key: sender.refusedKey, limit: limits.refused, windowSeconds }),
    ...(sender.isKnown && limits.accepted ? [peekRateLimit({ key: sender.key, limit: limits.accepted, windowSeconds })] : []),
  ]);
  return {
    retryAfter: counts.find((count) => !count.allowed)?.resetSeconds ?? null,
    accepted: async () => {
      await sender.proven();
      if (limits.accepted) await checkRateLimit({ key: sender.key, limit: limits.accepted, windowSeconds });
    },
    refused: async (answer) => {
      await checkRateLimit({ key: sender.refusedKey, limit: limits.refused, windowSeconds });
      return answer;
    },
  };
}

/** Test hook: no id is known any more. */
export function forgetSendersForTests() {
  known.clear();
}
