import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";

// One request can bring the answers of several addresses at once (the start of a page, a record's page; FE-01 and
// FE-03, audit of January 2027). The parts of the page keep asking for their own address, as they also do when they
// refresh; the first time, the answer is taken from here instead of from the server.
//   1. each answer is given once, then the address is asked for as always: a refresh never gets an old answer;
//   2. an answer nobody took is dropped after ten seconds, and all of them when something is saved (api.ts);
//   3. it belongs to the person who asked: another person or workspace never gets it;
//   4. what the server left out (a part that failed) is asked for on its own, and then says what is wrong.

/** As the server sends them (lib/server/page-parts.ts): the address, without /api, and what it would have answered. */
export type HandedAnswers = Record<string, { status: number; body: unknown }>;

const KEPT_MS = 10_000;
type Waiting = { scope: string; until: number; all: Promise<HandedAnswers | null> };
const waiting = new Map<string, Waiting>();
registerSessionCache(() => waiting.clear());

/** `asked` is on its way with the answers to `paths`. Call it before the parts that ask for them appear. */
export function handOver(paths: readonly string[], asked: Promise<HandedAnswers | null>) {
  const entry: Waiting = { scope: sessionCacheScope(), until: Infinity, all: asked.catch(() => null) };
  void entry.all.then(() => { entry.until = Date.now() + KEPT_MS; });
  for (const path of paths) waiting.set(path, entry);
}

/** The answer to `path`, once. Null: ask the server. The promise gives null when the answer wasn't among them. */
export function takeHanded(path: string): Promise<Response | null> | null {
  const entry = waiting.get(path);
  if (!entry) return null;
  waiting.delete(path);
  if (entry.scope !== sessionCacheScope() || entry.until < Date.now()) return null;
  return entry.all.then((answers) => {
    const answer = answers?.[path];
    if (!answer || entry.scope !== sessionCacheScope()) return null;
    return new Response(answer.status === 204 ? null : JSON.stringify(answer.body ?? null), { status: answer.status, headers: { "Content-Type": "application/json" } });
  });
}

export const dropHanded = () => waiting.clear();

/** fetch() of one of our own GET addresses, for the few places that don't use apiFetch. `path` is without /api. */
export async function fetchOrHanded(path: string): Promise<Response> {
  return (await takeHanded(path)) ?? fetch(`/api${path}`, { credentials: "same-origin" });
}
