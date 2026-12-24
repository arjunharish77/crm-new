import { NextResponse } from "next/server";
import { createDashboardWidgetForTenant, listDashboardWidgetsForTenant } from "@/lib/server/crm";
import { MAX_DASHBOARD_WIDGETS } from "@/lib/report-widget";
import { badRequest, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { requireCurrentUser } from "@/lib/server/auth";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const widgets = await listDashboardWidgetsForTenant(user);
    return NextResponse.json(widgets);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }

    return serverError("Failed to fetch dashboard widgets", error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => null);

    if (!body?.title || !body?.type) {
      return badRequest("title and type are required");
    }

    const widget = await createDashboardWidgetForTenant(user, body);
    return NextResponse.json(widget);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }
    if (error instanceof Error && error.message === "DASHBOARD_FULL") return userMessage(`A dashboard can have up to ${MAX_DASHBOARD_WIDGETS} widgets. Remove one, or use another tab.`);
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) {
      return badRequest("Advanced Reporting is not enabled for this workspace");
    }

    return serverError("Failed to create dashboard widget", error);
  }
}
