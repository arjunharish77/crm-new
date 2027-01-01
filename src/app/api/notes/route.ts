import { NextResponse } from "next/server";
import { createNoteForTenant, listNotesForTenant } from "@/lib/server/crm";
import { badRequest, notFound, serverError, unauthorized } from "@/lib/server/http";
import { requireCurrentUser } from "@/lib/server/auth";
import { noteCreate } from "@/lib/record-input";
import { route } from "@/lib/server/route";

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const { searchParams } = new URL(request.url);
    const entityType = searchParams.get("entityType");
    const entityId = searchParams.get("entityId");

    if (!entityType || !entityId) {
      return badRequest("entityType and entityId are required");
    }

    const notes = await listNotesForTenant(user, entityType, entityId);
    return NextResponse.json(notes);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") {
      return unauthorized();
    }
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") {
      return NextResponse.json({ message: "Record not found" }, { status: 404 });
    }

    return serverError("Failed to fetch notes", error);
  }
}

export const POST = route(
  { guard: requireCurrentUser, body: noteCreate, maxBytes: 1024 * 1024, once: "NOTE_CREATE", failed: "Failed to create note", onError: (error) => (error instanceof Error && error.message === "RECORD_NOT_FOUND" ? notFound("Record not found") : null) },
  ({ user, body }) => createNoteForTenant(user, body.entityType, body.entityId, body.content, body.mentions ?? undefined),
);
