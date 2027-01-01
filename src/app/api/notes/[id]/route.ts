import { NextResponse } from "next/server";
import { deleteNoteForTenant, updateNoteForTenant } from "@/lib/server/crm";
import { notFound, serverError, unauthorized } from "@/lib/server/http";
import { requireCurrentUser } from "@/lib/server/auth";
import { noteUpdate } from "@/lib/record-input";
import { route } from "@/lib/server/route";

export const PATCH = route(
  { guard: requireCurrentUser, params: ["id"], body: noteUpdate, maxBytes: 1024 * 1024, failed: "Failed to update note", onError: (error) => (error instanceof Error && error.message === "NOTE_NOT_FOUND" ? notFound("Note not found") : null) },
  ({ user, params, body }) => updateNoteForTenant(user, params.id, body.content, body.mentions ?? undefined),
);

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    await deleteNoteForTenant(user, id);
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }

    if (error instanceof Error && error.message === "NOTE_NOT_FOUND") {
      return NextResponse.json({ message: "Note not found" }, { status: 404 });
    }

    return serverError("Failed to delete note", error);
  }
}
