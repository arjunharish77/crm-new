import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { deleteTaskForTenant, getTaskForTenant, updateTaskForTenant } from "@/lib/server/tasks";
import { assertTaskLinksAllowed } from "@/lib/server/task-links";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";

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

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const existing = await getTaskForTenant(user, id);
    if (!existing) return NextResponse.json({ message: "Task not found" }, { status: 404 });
    await assertTaskLinksAllowed(user, body, existing);
    const task = await updateTaskForTenant(user, id, body);
    if (!task) return NextResponse.json({ message: "Task not found" }, { status: 404 });
    return NextResponse.json(task);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "TASK_TITLE_REQUIRED") return badRequest("Task title is required");
    if (error instanceof Error && error.message === "TASK_COMPLETION_NOTE_REQUIRED") return badRequest("This task requires a completion note before it can be marked complete");
    if (error instanceof Error && error.message === "TASK_BLOCKED_BY_INCOMPLETE_DEPENDENCY") return badRequest("This task is blocked by another task that isn't complete yet");
    return serverError("Failed to update task", error);
  }
}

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
