import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { handOverRecords, handoverCounts } from "@/lib/server/user-handover";
import { isHandoverKind } from "@/lib/user-handover";

type Context = { params: Promise<{ id: string }> };

function handoverError(error: unknown, message: string) {
  const code = error instanceof Error ? error.message : "";
  if (code === "UNAUTHORIZED") return unauthorized();
  if (code === "FORBIDDEN") return forbidden("Only admins can do this");
  if (code === "HANDOVER_SAME_PERSON") return badRequest("Choose someone else");
  if (code === "HANDOVER_TARGET_INACTIVE") return userMessage("Choose someone whose account is active.", 400);
  return serverError(message, error);
}

/** What a person has that can be handed over, by kind. */
export async function GET(request: Request, { params }: Context) {
  try {
    const admin = await requireTenantAdmin(request);
    if (!admin.tenantId) return badRequest("A tenant context is required");
    return NextResponse.json({ counts: await handoverCounts(admin, (await params).id) });
  } catch (error) {
    return handoverError(error, "Failed to count this person's records");
  }
}

/** Hands over the next batch; the answer's `next` is sent back as `cursor` until it is null. */
export async function POST(request: Request, { params }: Context) {
  try {
    const admin = await requireTenantAdmin(request);
    if (!admin.tenantId) return badRequest("A tenant context is required");
    const body = await request.json().catch(() => null);
    const kinds = Array.isArray(body?.kinds) ? body.kinds.filter(isHandoverKind) : [];
    if (typeof body?.newOwnerId !== "string" || !body.newOwnerId) return badRequest("Choose who gets the records");
    if (!kinds.length) return badRequest("Choose what to hand over");
    const cursor = body.cursor ?? null;
    if (cursor && (!isHandoverKind(cursor.kind) || typeof cursor.after !== "string")) return badRequest("Invalid cursor");
    return NextResponse.json(await handOverRecords(admin, (await params).id, { newOwnerId: body.newOwnerId, kinds, cursor }));
  } catch (error) {
    return handoverError(error, "Failed to hand over the records");
  }
}
