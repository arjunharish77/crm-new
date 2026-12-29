import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { ticketErrorResponse } from "@/lib/server/internal-tickets/errors";
import { downloadTicketFile, removeUnsentFile } from "@/lib/server/internal-tickets/files";
import { safeContentDispositionFilename } from "@/lib/server/http";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    const file = await downloadTicketFile(user, (await params).id);
    return new NextResponse(file.content, { headers: {
      "Content-Type": file.contentType, "Content-Disposition": `attachment; filename="${safeContentDispositionFilename(file.filename)}"`,
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
    } });
  } catch (error) {
    return ticketErrorResponse(error, "The file couldn't be opened. Try again.");
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireInternalUser(request);
    await removeUnsentFile(user, (await params).id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return ticketErrorResponse(error, "The file couldn't be removed. Try again.");
  }
}
