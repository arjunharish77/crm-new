import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { bulkUpdateTasksForTenant, createTaskForTenant, listTasksForTenant, listTasksPageForTenant, type TaskInput } from "@/lib/server/tasks";
import { assertTaskLinksAllowed } from "@/lib/server/task-links";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { taskCreate } from "@/lib/record-input";
import { route } from "@/lib/server/route";
import { taskFiltersOf } from "./list-filters";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const { searchParams } = new URL(request.url);
    const filters = taskFiltersOf(searchParams, user);
    // With ?page= the response is one page plus the total; without it, the plain array that
    // the record panels and other callers already use.
    if (searchParams.has("page")) {
      return NextResponse.json(await listTasksPageForTenant(user, filters, Number(searchParams.get("page")), Number(searchParams.get("limit") ?? 25)));
    }
    const tasks = await listTasksForTenant(user, filters);
    return NextResponse.json(tasks);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch tasks", error);
  }
}

export const POST = route(
  {
    guard: requireCurrentUser, body: taskCreate, maxBytes: 1024 * 1024, once: "TASK_CREATE", failed: "Failed to create task",
    onError: (error) => (error instanceof Error && error.message === "TASK_TITLE_REQUIRED" ? badRequest("Task title is required") : null),
  },
  async ({ user, body: sent }) => {
    const body = sent as TaskInput;
    await assertTaskLinksAllowed(user, body);
    return createTaskForTenant(user, body);
  },
);

export async function PATCH(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => ({}));
    await assertTaskLinksAllowed(user, { ownerId: body?.ownerId });
    const result = await bulkUpdateTasksForTenant(user, body);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to update tasks", error);
  }
}
