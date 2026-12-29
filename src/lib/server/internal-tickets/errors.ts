import { NextResponse } from "next/server";
import { forbidden, notFound, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { TICKET_NOT_FOUND_MESSAGE } from "@/lib/server/internal-tickets/access";

/** A refusal written for the person: shown as it is. `fields` puts messages beside their inputs. */
export class TicketError extends Error {
  constructor(message: string, public readonly status = 400, public readonly fields: Record<string, string> | null = null, public readonly extra: Record<string, unknown> | null = null) {
    super(message);
    this.name = "TicketError";
  }
}
export const ticketNotFound = () => new TicketError(TICKET_NOT_FOUND_MESSAGE, 404);
/** Somebody else changed it first, or it has moved on: the screen reloads the ticket. */
export const ticketMoved = (message: string) => new TicketError(message, 409);

type Issues = { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
export function ticketInputError(error: Issues, fallback = "Some of this can't be saved. Check the marked fields."): TicketError {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) fields[issue.path.map(String).join(".")] ??= issue.message;
  const only = Object.values(fields);
  return new TicketError(only.length === 1 && !/^Invalid|expected/i.test(only[0]) ? only[0] : fallback, 400, fields);
}

export function ticketErrorResponse(error: unknown, fallback: string) {
  if (error instanceof TicketError) {
    if (error.fields || error.extra) return NextResponse.json({ code: "USER_MESSAGE", message: error.message, ...(error.fields ? { fieldErrors: error.fields } : {}), ...error.extra }, { status: error.status });
    return userMessage(error.message, error.status);
  }
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  if (error instanceof Error && error.message === "TENANT_CONTEXT_REQUIRED") return forbidden("Open a workspace first.");
  if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Internal Tickets isn't switched on for this workspace.");
  if (error instanceof Error && error.message === "NOT_FOUND") return notFound();
  // Text the database can't hold (a zero character, half of an emoji): the sender's to put right, not a fault here.
  if (["22021", "22P05"].includes((error as { code?: string } | null)?.code ?? "")) return userMessage("This has a character that can't be saved. Remove it and try again.", 400);
  return serverError(fallback, error);
}
