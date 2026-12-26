import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";
import { RECYCLE_BIN_MAX_IDS } from "@/lib/recycle-bin";

export function recycleBinError(error: unknown, message: string) {
  const code = error instanceof Error ? error.message : "";
  if (code === "UNAUTHORIZED") return unauthorized();
  if (code === "FORBIDDEN") return forbidden("Only admins can do this");
  if (code === "RECYCLE_BIN_NOTHING_CHOSEN") return badRequest("Choose at least one record");
  if (code === "RECYCLE_BIN_TOO_MANY") return badRequest(`At most ${RECYCLE_BIN_MAX_IDS} records at a time`);
  return serverError(message, error);
}
