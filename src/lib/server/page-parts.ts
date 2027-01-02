import { runWithTenantContext, getTenantContext } from "@/lib/db/tenant-context";
import { withKnownUser, type CurrentUser } from "@/lib/server/auth";
import { logEvent } from "@/lib/server/logger";
import type { HandedAnswers } from "@/lib/handed-answers";

// Several addresses answered in one request (FE-01 and FE-03, audit of January 2027). Each part is the GET of its own
// route, run here with the address it has on its own: the same access rule, module, hidden fields and words, written
// once. Only who is asking isn't looked up again, and the whole counts as one request.

export type PagePart = { path: string; get: (request: Request) => Promise<Response> };

// As many as run side by side: each may hold a database connection, and the pool is for everybody.
const AT_ONCE = 5;

/** What the parts would have answered. One that failed on our side, or isn't there after `longestWaitMs`, is left out: the browser then asks for it itself. */
export async function answerParts(request: Request, user: CurrentUser, parts: readonly PagePart[], longestWaitMs?: number): Promise<HandedAnswers> {
  const answers: HandedAnswers = {};
  const queue = [...parts];
  const origin = new URL(request.url).origin;
  const context = { tenantId: user.tenantId ?? null, userId: user.id, roleId: user.roleId ?? null, requestId: getTenantContext()?.requestId ?? null };
  const headers = new Headers(request.headers);
  for (const name of ["content-length", "content-type", "if-none-match", "if-modified-since", "idempotency-key"]) headers.delete(name);

  const one = async ({ path, get }: PagePart) => {
    try {
      const asked = withKnownUser(new Request(`${origin}/api${path}`, { headers }), user);
      // Its own context: a part that changes it doesn't change it for the one beside it.
      const response = await runWithTenantContext({ ...context }, () => get(asked));
      // 429 and 5xx: for the browser to ask again. 401 can't be: the person is known.
      if (response.status >= 500 || response.status === 429 || response.status === 401) return;
      if (response.status === 204) { answers[path] = { status: 204, body: null }; return; }
      if (!response.headers.get("content-type")?.includes("application/json")) return;
      answers[path] = { status: response.status, body: await response.json() };
    } catch (error) {
      logEvent("warn", "PAGE_PART_FAILED", { path: path.split("?")[0].replace(/[0-9a-f-]{20,}/gi, "[id]"), message: error instanceof Error ? error.message : String(error) });
    }
  };
  const all = Promise.all(Array.from({ length: Math.min(AT_ONCE, queue.length) }, async () => { for (let part = queue.shift(); part; part = queue.shift()) await one(part); }));
  if (longestWaitMs === undefined) { await all; return answers; }
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([all, new Promise((resolve) => { timer = setTimeout(resolve, longestWaitMs); })]).finally(() => clearTimeout(timer));
  queue.length = 0;
  return { ...answers };
}
