import { CaseBulkError } from "@/lib/server/cases-bulk";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";

export function caseBulkErrorResponse(error: unknown, fallback: string) {
  if (error instanceof CaseBulkError) return userMessage(error.message, error.status);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  if (error instanceof Error && error.message === "TENANT_CONTEXT_REQUIRED") return forbidden("Open a workspace first.");
  if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Service desk is not enabled for this workspace");
  return serverError(fallback, error);
}
