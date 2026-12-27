import { NextResponse } from "next/server";
import { cloneSavedViewForTenant, deleteSavedViewForTenant, updateSavedViewForTenant } from "@/lib/server/crm";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized, userMessage } from "@/lib/server/http";

const VIEW_NOT_FOUND = "This view was deleted, or you can't open it.";

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const body = await request.json().catch(() => ({}));
    const view = await updateSavedViewForTenant(user, id, body);
    return NextResponse.json(view);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }
    if (error instanceof Error && error.message === "SAVED_VIEW_NOT_FOUND") {
      return userMessage(VIEW_NOT_FOUND, 404);
    }
    if (error instanceof Error && error.message === "FORBIDDEN") {
      return userMessage("Only the view's owner or an admin can change it.", 403);
    }
    if (error instanceof Error && error.message === "OWNER_NOT_FOUND") {
      return userMessage("That person isn't part of this workspace.");
    }

    return serverError("Failed to update saved view", error);
  }
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    if (searchParams.get("action") !== "clone") {
      return NextResponse.json({ message: "Unsupported action" }, { status: 400 });
    }
    const view = await cloneSavedViewForTenant(user, id);
    return NextResponse.json(view);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }

    return serverError("Failed to clone saved view", error);
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const archived = await deleteSavedViewForTenant(user, id);
    return NextResponse.json({ success: true, purgeAfter: archived?.purgeAfter ?? null });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }
    if (error instanceof Error && error.message === "SAVED_VIEW_NOT_FOUND") {
      return userMessage(VIEW_NOT_FOUND, 404);
    }
    if (error instanceof Error && error.message === "FORBIDDEN") {
      return userMessage("Only the view's owner or an admin can delete it.", 403);
    }

    return serverError("Failed to delete saved view", error);
  }
}
