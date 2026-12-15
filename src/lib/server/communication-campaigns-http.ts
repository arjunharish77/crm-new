import { NextResponse } from "next/server";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { CommGateError } from "@/lib/server/comm-gates";
import { CAMPAIGN_ERROR_MESSAGES, CampaignServiceError } from "@/lib/server/communication-campaigns";

// Communications P3 WP-3A: one error mapping for /api/communications/campaigns/**. Bodies carry the
// stable code (`errorCode`) and a plain message (code USER_MESSAGE, src/lib/api.ts). Every answer is
// no-store. Unknown failures go through serverError (operation + error class only, never the body).
const GATE_MESSAGES: Record<string, string> = {
  FEATURE_DISABLED: "Email campaigns aren't turned on for this workspace. Ask Unnatify support.",
  TRIAL_EXPIRED: "The email campaigns trial for this workspace has ended.",
  TENANT_INACTIVE: "This workspace isn't active.",
  FORBIDDEN: "You don't have the email campaign right this needs.",
  COMMUNICATIONS_PAUSED: "Sending is paused for all workspaces right now.",
  ACTION_UNAVAILABLE: "This isn't available yet.",
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
};

const NO_STORE = { "Cache-Control": "no-store" };

export function campaignErrorResponse(error: unknown, fallback: string) {
  if (error instanceof CampaignServiceError) {
    return NextResponse.json(
      { code: "USER_MESSAGE", errorCode: error.code, message: CAMPAIGN_ERROR_MESSAGES[error.code], ...(error.details?.errors ? { errors: error.details.errors } : {}), ...(error.details?.field ? { field: error.details.field } : {}), ...(error.details?.fields ? { fields: error.details.fields } : {}), ...(error.details?.earliestAt ? { earliestAt: error.details.earliestAt } : {}) },
      { status: error.status, headers: NO_STORE },
    );
  }
  if (error instanceof CommGateError) {
    return NextResponse.json({ code: "USER_MESSAGE", errorCode: error.code, message: GATE_MESSAGES[error.code] ?? "This action isn't allowed." }, { status: error.status, headers: NO_STORE });
  }
  if (error instanceof Error && error.message === "UNAUTHORIZED") return withNoStore(unauthorized());
  if (error instanceof Error && error.message === "FORBIDDEN") return withNoStore(forbidden());
  return withNoStore(serverError(fallback, error));
}

function withNoStore(response: Response) {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export function noStore(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** The request body as an object, or a value the strict schema refuses (never silently `{}` for junk). */
export async function readJson(request: Request): Promise<unknown> {
  return request.json().catch(() => null);
}
