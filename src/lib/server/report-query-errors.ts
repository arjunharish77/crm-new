import { NextResponse } from "next/server";
import { badRequest, forbidden, notFound, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { AccessDeniedError } from "@/lib/server/module-access-error";

// What a person reads when a custom report, a metric or a dashboard widget can't be worked out. The
// messages say what to do, so they go out as USER_MESSAGE; without it apiFetch shows a generic line.
export function reportQueryErrorResponse(error: unknown, fallback: string): NextResponse {
  if (error instanceof AccessDeniedError) return userMessage(error.userMessage, 403);
  if (!(error instanceof Error)) return serverError(fallback, error);
  if (error.message === "UNAUTHORIZED") return unauthorized();
  if (error.message === "FORBIDDEN") return forbidden();
  if (error.message === "METRIC_NOT_FOUND" || error.message === "CALCULATED_METRIC_NOT_FOUND") return notFound("Metric not found");
  if (error.message === "CUSTOM_REPORT_NOT_FOUND") return userMessage("Report not found. It may have been deleted, or its owner may have stopped sharing it.", 404);
  if (error.message === "REPORT_QUERY_TIMEOUT") return userMessage("This took too long to work out, so it was stopped. Try fewer related records or a filter that finds fewer of them.", 504);
  if (error.message === "WIDGET_TIMEOUT") return userMessage("This took too long, so it was stopped. Try a shorter date range.", 504);
  if (error.message === "REPORT_SOURCE_VIEW_NOT_FOUND") return userMessage("The view this report draws from was deleted or archived. Choose other records.");
  if (error.message === "REPORT_SOURCE_VIEW_UNSUPPORTED") {
    const field = (error as { field?: string }).field;
    return userMessage(`The view this report draws from uses ${field === "OR" ? "\"match any\" filters" : `a filter (${field})`} a report can't apply. Choose "All records you can see" or another view.`);
  }
  if (error.message.startsWith("FEATURE_DISABLED")) return userMessage("Advanced Reporting is not enabled for this workspace");
  if (/Unsupported|required|definition/i.test(error.message)) return badRequest(error.message);
  return serverError(fallback, error);
}
