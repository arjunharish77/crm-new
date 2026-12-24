import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { checkDuplicateLead } from "@/lib/server/lead-duplicate-check";
import { checkRateLimit, RateLimitExceededError } from "@/lib/server/rate-limit";
import { assertLeadAction } from "@/lib/server/template-access";

// The form asks at most twice a second while someone types, and a busy day of adding leads stays far
// below the hourly figure. Past these, the answers would only serve to test which emails and phone
// numbers the workspace already has.
const CHECK_LIMITS = [{ name: "minute", limit: 120, windowSeconds: 60 }, { name: "hour", limit: 1500, windowSeconds: 3600 }] as const;

// POST /api/leads/duplicate-check: the workspace's duplicate rules for a lead being typed, for
// anyone who may create leads. A POST that saves nothing, so names, emails and phone numbers stay
// out of addresses and access logs.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    assertLeadAction(user, "create");
    for (const { name, limit, windowSeconds } of CHECK_LIMITS) {
      const usage = await checkRateLimit({ key: `lead-duplicate-check:${user.tenantId ?? "platform"}:${user.id}:${name}`, limit, windowSeconds });
      if (!usage.allowed) throw new RateLimitExceededError(usage.resetSeconds);
    }
    const draft = await request.json().catch(() => null);
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) return badRequest("Send the lead's fields");
    return NextResponse.json(await checkDuplicateLead(user, draft));
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to check for duplicate leads", error);
  }
}
