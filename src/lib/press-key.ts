import { browserUuid } from "./browser-id";
import { registerSessionCache } from "./session-cache-registry";

// BE-116 (audit of January 2027): one key per press of a button that creates or sends something. The server does the work
// of a key once and gives the same answer again (lib/server/route-once.ts). apiFetch asks here; no screen has to.
//
// A press is known by its address and its content. Its key stays as long as nobody knows what became of it: while the
// request runs, and after a timeout, a lost answer or a fault of the server. It is forgotten with an answer: done, or
// "correct this". So the same thing made again on purpose, after the first was saved, has a key of its own.
// In memory only, and dropped when somebody else signs in.

/** The requests whose routes take a key (`once` of lib/server/route.ts, and the lead create). tests/press-key.test.ts compares the two. */
export const ONCE_PATHS: readonly RegExp[] = [
  /^\/(?:leads|opportunities|tasks|activities|notes|cases)$/,
  /^\/cases\/[^/?]+\/comments$/,
  /^\/communications\/(?:outbox|compose\/email)$/,
  /^\/gamification\/me\/redemptions$/,
];

/** After this long somebody who sends the same again means a second one. */
const KEPT_MS = 10 * 60_000;
/** Still being worked on, asked too much, not reached: the press isn't over. Any other refusal is an answer. */
const NOT_OVER = new Set([408, 425, 429]);

type Press = { key: string; body: string; triedAt: number; answer: Promise<unknown> | null };
const presses = new Map<string, Press>();
registerSessionCache(() => presses.clear());

// A task's comment carries the moment it was written, which is another one at the second press.
const withoutNow = (body: string, now: number) => body.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, (moment) => (Math.abs(Date.parse(moment) - now) < 5000 ? "now" : moment));

/** What tells this press from others; null for a request that goes without a key. */
export function pressOf(endpoint: string, options: RequestInit): { name: string; body: string } | null {
  if (options.method?.toUpperCase() !== "POST" || typeof options.body !== "string" || !ONCE_PATHS.some((path) => path.test(endpoint))) return null;
  // A caller with headers of its own or one that can cancel looks after its request itself.
  if (Object.keys(options).some((name) => name !== "method" && name !== "body")) return null;
  return { name: `${endpoint}\n${withoutNow(options.body, Date.now())}`, body: options.body };
}

/** Sends a press with its key. A second one while the first runs waits for the same answer; `send` gets the content of the first. */
export async function pressOnce<T>({ name, body }: { name: string; body: string }, send: (key: string, body: string) => Promise<T>): Promise<T> {
  const now = Date.now();
  for (const [other, { answer, triedAt }] of presses) if (!answer && now - triedAt > KEPT_MS) presses.delete(other);
  const before = presses.get(name);
  if (before?.answer) return structuredClone(await before.answer) as T;
  const press: Press = before ?? { key: browserUuid(), body, triedAt: now, answer: null };
  presses.set(name, press);
  const forget = () => { if (presses.get(name) === press) presses.delete(name); };
  const answer = send(press.key, press.body);
  press.answer = answer;
  try {
    const given = await answer;
    forget();
    return given;
  } catch (error) {
    Object.assign(press, { answer: null, triedAt: Date.now() });
    const { status = 0, body: said } = error as { status?: number; body?: { errorCode?: string } };
    if (status >= 400 && status < 500 && !NOT_OVER.has(status) && said?.errorCode !== STILL_WORKING) forget();
    throw error;
  }
}

/** route-once.ts: the first request with this key hasn't ended yet. */
export const STILL_WORKING = "STILL_WORKING";
/** Instead of the server's words about a key that was used for something else, which are for programs. */
export const KEY_REFUSED = "This may have been saved already. Check before you try again.";
