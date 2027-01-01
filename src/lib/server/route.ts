import { NextResponse } from "next/server";
import type { z } from "zod";
import { beginRequestContext } from "@/lib/db/tenant-context";
import { checkInput, type FieldLabels } from "@/lib/server/check-input";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { logEvent } from "@/lib/server/logger";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { readAtMost } from "@/lib/server/read-at-most";
import { answerOnce } from "@/lib/server/route-once";

// CQ-06 (audit of January 2027): the frame of a route, once.
//
//   export const POST = route(
//     { guard: requireTenantAdmin, workspace: true, module: "SERVICE_DESK", body: schema, failed: "The case couldn't be saved" },
//     ({ user, body }) => createCase(user, body),
//   );
//
// In this order: the guard, an open workspace, the module, the body (size, JSON, schema), a repeated request, the
// handler. What the handler gives back is sent as JSON ({ ok: true } for nothing), a Response as it is. A rule that
// refuses what somebody typed throws a UserError (lib/user-error.ts); any other error is answered by serverError with
// `failed`. Public pages, signed webhooks and uploads that read the stream themselves have their own frames.

/** Thrown by a guard or a handler to answer with exactly this. */
export class Answered extends Error {
  constructor(readonly response: Response) { super("ANSWERED"); this.name = "Answered"; }
}

type Body = z.ZodType | "json" | undefined;
type BodyOf<B> = B extends z.ZodType ? z.output<B> : B extends "json" ? unknown : null;
type UserOf<U, W> = W extends true | string ? U & { tenantId: string } : U;

export type RouteOptions<U, P extends string, B extends Body, W extends true | string | undefined> = {
  /** Who may: requireCurrentUser, requireTenantAdmin, requirePlatformAdmin, or your own built on them. Without one, anybody. */
  guard?: (request: Request) => Promise<U>;
  /** The person must have a workspace open; a string is the refusal in the route's own words. */
  workspace?: W;
  module?: string;
  /** The names in the route's address: ["id"] for [id]. */
  params?: readonly P[];
  /** A zod schema, or "json" for a body the handler checks itself. Never read for GET and HEAD. */
  body?: B;
  /** 256 KB unless given. */
  maxBytes?: number;
  /** The fields' names on the screen, for the sentences of a schema. */
  labels?: FieldLabels;
  words?: { tooLarge?: string; unreadable?: string };
  /**
   * A fixed name for this route: a request sent again with the same Idempotency-Key gets the first answer. The answer
   * is kept for 30 days, so not for one with a secret in it. Needs a guard; does nothing for a person without a workspace.
   * The browser sends the key for the addresses in lib/press-key.ts: add a new one there.
   */
  once?: string;
  /** What the person reads when it is our fault: "The case couldn't be saved". */
  failed: string;
  /** A module's own answers to its own errors. Null or undefined: not one of them. */
  onError?: (error: unknown) => Response | null | undefined;
};

const MAX_BYTES = 256 * 1024, SLOW_MS = 2000;
const TOO_LARGE = "This is too large to send. Make it smaller and try again.", UNREADABLE = "This can't be read.";

/** The address without its query, its ids and its tokens: only parts that look like words of ours stay. */
const pathOf = (request: Request) => new URL(request.url).pathname.split("/").map((part) => (!part || (part.length <= 40 && /^(?:[a-z]+(?:-[a-z]+)*\d?|v\d)$/.test(part)) ? part : "[id]")).join("/");

/** Kept by nobody on the way, unless the route says otherwise. */
function notStored(response: Response): Response {
  if (response.headers.has("cache-control")) return response;
  // The headers of Response.redirect() and of an answer fetched from elsewhere can't be changed.
  try { response.headers.set("Cache-Control", "no-store"); return response; } catch { /* a copy below */ }
  const copy = new Response(response.body, response);
  copy.headers.set("Cache-Control", "no-store");
  return copy;
}

function failedAnswer(error: unknown, failed: string, onError?: (error: unknown) => Response | null | undefined): Response {
  if (error instanceof Answered) return error.response;
  const own = onError?.(error);
  if (own) return own;
  const message = error instanceof Error ? error.message : "";
  if (message === "UNAUTHORIZED") return unauthorized();
  if (message === "FORBIDDEN") return forbidden();
  if (message === "TENANT_CONTEXT_REQUIRED") return forbidden("Open a workspace first.");
  return serverError(failed, error);
}

/** As Next wants a handler: the second argument only for an address with names in it, and then always there. */
type Handler<P extends string> = [P] extends [never] ? (request: Request) => Promise<Response> : (request: Request, context: { params: Promise<Record<P, string>> }) => Promise<Response>;

export function route<U = null, const P extends string = never, B extends Body = undefined, const W extends true | string | undefined = undefined>(
  options: RouteOptions<U, P, B, W>,
  handler: (given: { request: Request; user: UserOf<U, W>; params: Record<P, string>; body: BodyOf<B> }) => unknown,
): Handler<P> {
  async function answer(request: Request, context?: { params: Promise<Record<P, string>> }): Promise<Response> {
    const user = (options.guard ? await options.guard(request) : null) as unknown as UserOf<U, W>;
    const who = user as unknown as { id?: string; tenantId?: string | null; isPlatformAdmin?: boolean } | null;
    if (options.workspace && !who?.tenantId) return forbidden(typeof options.workspace === "string" ? options.workspace : "Open a workspace first.");
    if (options.module) await assertTenantModule(who ?? {}, options.module);
    let body: unknown = null;
    if (options.body && request.method !== "GET" && request.method !== "HEAD") {
      const text = await readAtMost(request, options.maxBytes ?? MAX_BYTES);
      if (text === null) return userMessage(options.words?.tooLarge ?? TOO_LARGE, 413);
      try { body = text ? JSON.parse(text) : null; } catch { return userMessage(options.words?.unreadable ?? UNREADABLE); }
      if (options.body !== "json") body = checkInput(options.body as z.ZodType, body, options.labels);
    }
    const params = ((await context?.params) ?? {}) as Record<P, string>;
    const work = async () => {
      const result = await handler({ request, user, params, body: body as BodyOf<B> });
      return result instanceof Response ? result : NextResponse.json(result ?? { ok: true });
    };
    return options.once && who?.id && who.tenantId ? answerOnce(request, { ...who, id: who.id, tenantId: who.tenantId }, options.once, { params, body }, work) : work();
  }

  return (async function handle(request: Request, context?: { params: Promise<Record<P, string>> }): Promise<Response> {
    // Before the first await: see beginRequestContext.
    beginRequestContext(request.headers.get("x-request-id"));
    const startedAt = performance.now();
    let response: Response;
    try { response = await answer(request, context); } catch (error) { response = failedAnswer(error, options.failed, options.onError); }
    const durationMs = Math.round(performance.now() - startedAt);
    if (durationMs >= SLOW_MS) logEvent("warn", "SLOW_REQUEST", { method: request.method, path: pathOf(request), status: response.status, durationMs });
    return notStored(response);
  }) as Handler<P>;
}
