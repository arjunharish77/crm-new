import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { forbidden, notFound, serverError, unauthorized } from "@/lib/server/http";
import { readPreparedImport } from "@/lib/server/mcp/imports";

// The rows of an import an AI app prepared, for the admin who starts or rejects it. Only while it waits:
// afterwards the rows are gone.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const prepared = await readPreparedImport(user as never, (await params).id);
    return prepared ? NextResponse.json(prepared, { headers: { "Cache-Control": "no-store" } }) : notFound("This import isn't waiting any more.");
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("Only admins can do this");
    return serverError("Failed to read the rows of the import", error);
  }
}
