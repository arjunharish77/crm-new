import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";

// Why a scheduled report's file can't be opened, in words for the person (both delivery routes).
// "Not found" and "someone else's" read the same, so a link tells a stranger nothing.
const REFUSALS: Record<string, [message: string, status: number]> = {
  REPORT_DELIVERY_NOT_FOUND: ["This file opens only for the person who set up the report. Sign in with that account, or ask them for it.", 404],
  REPORT_DELIVERY_HAS_NO_FILE: ["This report was sent as a link, so there is no file.", 404],
  REPORT_DELIVERY_EXPIRED: ["This file is no longer kept. Open the report to see it, or wait for the next one.", 410],
  REPORT_DELIVERY_NOT_READY: ["This file isn't ready yet. Try again in a minute.", 409],
};

export function reportDeliveryErrorResponse(error: unknown) {
  const code = error instanceof Error ? error.message : "";
  if (code === "UNAUTHORIZED") return unauthorized();
  if (code === "ACCOUNT_DEACTIVATED") return forbidden("This account has been deactivated");
  if (code === "TENANT_SUSPENDED") return forbidden("This workspace has been suspended");
  if (code.startsWith("FEATURE_DISABLED")) return forbidden("Reports aren't switched on for this workspace.");
  if (code === "FORBIDDEN" || code.startsWith("MODULE_")) return forbidden("Your role can't open reports. Ask a workspace admin.");
  if (REFUSALS[code]) return userMessage(...REFUSALS[code]);
  return serverError("Failed to open the report file", error);
}
