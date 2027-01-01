import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { deleteTaskForTenant, getTaskForTenant, updateTaskForTenant, type TaskInput } from "@/lib/server/tasks";
import { assertTaskLinksAllowed } from "@/lib/server/task-links";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { taskUpdate } from "@/lib/record-input";
import { route } from "@/lib/server/route";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const task = await getTaskForTenant(user, id);
    if (!task) return NextResponse.json({ message: "Task not found" }, { status: 404 });
    return NextResponse.json(task);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch task", error);
  }
}

const REFUSED: Record<string, string> = {
  TASK_TITLE_REQUIRED: "Task title is required",
  TASK_COMPLETION_NOTE_REQUIRED: "This task requires a completion note before it can be marked complete",
  TASK_BLOCKED_BY_INCOMPLETE_DEPENDENCY: "This task is blocked by another task that isn't complete yet",
};

export const PATCH = route(
  {
    guard: requireCurrentUser, params: ["id"], body: taskUpdate, maxBytes: 1024 * 1024, failed: "Failed to update task",
    onError: (error) => (error instanceof Error && REFUSED[error.message] ? badRequest(REFUSED[error.message]) : null),
  },
  async ({ user, params: { id }, body: sent }) => {
    const body = sent as TaskInput;
    const existing = await getTaskForTenant(user, id);
    if (!existing) return NextResponse.json({ message: "Task not found" }, { status: 404 });
    await assertTaskLinksAllowed(user, body, existing);
    return (await updateTaskForTenant(user, id, body)) ?? NextResponse.json({ message: "Task not found" }, { status: 404 });
  },
);

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const task = await deleteTaskForTenant(user, id);
    if (!task) return NextResponse.json({ message: "Task not found" }, { status: 404 });
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to delete task", error);
  }
}
