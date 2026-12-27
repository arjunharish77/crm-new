import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";
import { ImportUndoError, planImportUndo, undoImport } from "@/lib/server/import-undo";

type Params = { params: Promise<{ id: string }> };

function failed(error: unknown, message: string) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
  if (error instanceof Error && error.message === "IMPORT_NOT_FOUND") return notFound("Import not found");
  if (error instanceof ImportUndoError) return badRequest(error.userMessage);
  return serverError(message, error);
}

// What undoing this import would do. Changes nothing.
export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireTenantAdmin(request);
    return NextResponse.json(await planImportUndo(user as never, (await params).id));
  } catch (error) {
    return failed(error, "Couldn't check this import");
  }
}

// Moves what the import created to the recycle bin, a few seconds at a time: { from } is the `next` of
// the answer before it, until `next` is null.
export async function POST(request: Request, { params }: Params) {
  try {
    const user = await requireTenantAdmin(request);
    const body = await request.json().catch(() => null);
    const from = Number(body?.from ?? 0);
    return NextResponse.json(await undoImport(user as never, (await params).id, Number.isFinite(from) ? from : 0));
  } catch (error) {
    return failed(error, "Couldn't undo this import");
  }
}
