import { NextResponse } from "next/server";
import { forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";
import { UsageLimitError } from "@/lib/server/usage-limits";

/** A refusal written for the person who reads it: shown as it is. `fields` puts messages beside their inputs. */
export class PortalError extends Error {
  readonly code: string; readonly fields: Record<string, string> | null; readonly extra: Record<string, unknown> | null;
  constructor(message: string, readonly status = 400, options: { code?: string; fields?: Record<string, string> | null; extra?: Record<string, unknown> | null } = {}) {
    super(message);
    this.name = "PortalError";
    this.code = options.code ?? "USER_MESSAGE"; this.fields = options.fields ?? null; this.extra = options.extra ?? null;
  }
}
export const portalNotFound = () => new PortalError("This portal doesn't exist, or you don't have access to it.", 404);

type Issues = { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
export function portalInputError(error: Issues, fallback = "Some of this can't be saved. Check the marked fields."): PortalError {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) fields[issue.path.map(String).join(".")] ??= issue.message;
  const only = Object.values(fields);
  return new PortalError(only.length === 1 && !/^Invalid|expected/i.test(only[0]) ? only[0] : fallback, 400, { fields });
}

const answer = (error: PortalError) => NextResponse.json({ code: error.code, message: error.message, ...(error.fields ? { fields: error.fields, fieldErrors: error.fields } : {}), ...error.extra }, { status: error.status, headers: { "Cache-Control": "no-store" } });
/** Text the database can't hold (a zero character, half of an emoji): the sender's to put right. */
const badText = (error: unknown) => ["22021", "22P05"].includes((error as { code?: string } | null)?.code ?? "");

export function portalErrorResponse(error: unknown, fallback: string) {
  if (error instanceof PortalError) return answer(error);
  if (error instanceof UsageLimitError) return answer(new PortalError(error.explanation, 409));
  const message = error instanceof Error ? error.message : "";
  if (message === "UNAUTHORIZED") return unauthorized();
  if (message === "FORBIDDEN") return forbidden();
  if (message === "TENANT_CONTEXT_REQUIRED") return forbidden("Open a workspace first.");
  if (message.startsWith("MODULE_DISABLED")) return forbidden("Portals isn't switched on for this workspace.");
  if (message === "NOT_FOUND") return notFound();
  if (badText(error)) return answer(new PortalError("This has a character that can't be saved. Remove it and try again."));
  return serverError(fallback, error);
}

/** For the people on a portal: nothing about the CRM behind it ever comes out. */
export function siteErrorResponse(error: unknown) {
  if (error instanceof PortalError) return answer(error);
  if (badText(error)) return answer(new PortalError("This has a character that can't be saved. Remove it and try again."));
  if (error instanceof UsageLimitError) return answer(new PortalError("We can't take this at the moment. Please try again later.", 503));
  serverError("PORTAL_REQUEST_FAILED", error);
  return NextResponse.json({ code: "TRY_AGAIN", message: "Something went wrong on our side. Please try again in a moment." }, { status: 500, headers: { "Cache-Control": "no-store" } });
}
