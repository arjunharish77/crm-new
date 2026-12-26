import { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { serverError } from "@/lib/server/http";
import { getQueuePauseStates, QueuePauseError, setQueuePaused } from "@/lib/server/job-queue-pause";
import { PASSWORD_CHANGE_REQUIRED, PasswordChangeRequiredError } from "@/lib/server/password-change-required";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { checkRateLimit, RateLimitExceededError } from "@/lib/server/rate-limit";

export const dynamic = "force-dynamic";

// Super Admin › Failed jobs: pause and resume one of the worker's queues (job-queue-pause.ts).
// GET: every queue, paused or not, with who paused it, when and why, and the jobs that run on it.
// POST { queue, paused, reason, confirmation: "PAUSE" | "RESUME" }: pause or resume, written to the
// platform audit log in the same transaction. Platform admins only, checked before the body is read,
// with the saved membership read again for a change.
const WRITE_LIMIT = { limit: 20, windowSeconds: 600 } as const;
const MAX_BODY_BYTES = 4 * 1024;

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) => NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });

function failure(error: unknown, operation: string) {
  if (error instanceof QueuePauseError) return answer({ code: error.code }, error.status);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return answer({ code: "UNAUTHORIZED", message: "Unauthorized" }, 401);
  if (error instanceof Error && error.message === "FORBIDDEN") return answer({ code: "FORBIDDEN", message: "Forbidden" }, 403);
  if (error instanceof RateLimitExceededError) return answer({ code: "RATE_LIMITED" }, 429, { "Retry-After": String(error.retryAfterSeconds) });
  if (error instanceof PasswordChangeRequiredError) return answer({ code: PASSWORD_CHANGE_REQUIRED }, 403);
  return serverError(`Failed to ${operation}`, error);
}

export async function GET(request: Request) {
  try {
    await requirePlatformAdmin(request);
    return answer({ queues: await getQueuePauseStates() });
  } catch (error) {
    return failure(error, "read the job queues");
  }
}

export async function POST(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request);
    await requireSavedPlatformAdmin(admin);
    const limited = await checkRateLimit({ key: `platform-queue-pause:${admin.id}`, ...WRITE_LIMIT });
    if (!limited.allowed) throw new RateLimitExceededError(limited.resetSeconds);
    let body: unknown = null;
    try {
      const text = await request.text();
      body = text.length > MAX_BODY_BYTES ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    const queue = await setQueuePaused(admin, body, { requestId: request.headers.get("x-request-id"), sourceIp: clientIpFromHeaders(request.headers) });
    return answer({ queue });
  } catch (error) {
    return failure(error, "change the job queue");
  }
}
