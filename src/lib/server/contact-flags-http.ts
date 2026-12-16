import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { serverError, unauthorized } from "@/lib/server/http";
import {
  CONTACT_FLAG_ERROR_MESSAGES, CONTACT_FLAG_ERROR_STATUS, ContactFlagError, getContactFlagsCard, updateContactFlags, type FlagEntityType,
} from "@/lib/server/contact-flags-service";
import { assertLeadAction, assertOpportunityRecordsAction } from "@/lib/server/template-access";

// Permission template actions (16 Dec 2026): changing do-not-contact flags is an Edit of the record.
async function assertFlagEdit(user: any, entityType: FlagEntityType, ids: unknown) {
  const list = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  if (entityType === "LEAD") assertLeadAction(user, "edit");
  else await assertOpportunityRecordsAction(user, "edit", list);
}

// Owner decision 14 Dec 2026 (do-not-contact flags): the four routes' shared handling. Errors carry a stable
// `errorCode` and a plain message; skipped records are id + reason only.
//   GET  /api/leads/{id}/contact-flags, /api/opportunities/{id}/contact-flags      the card
//   PUT  same paths, body { doNotEmail?: boolean, doNotCall?, doNotSms?, doNotWhatsapp? }   one record
//   POST /api/leads/bulk/contact-flags, /api/opportunities/bulk/contact-flags
//        body { ids: string[], changes: { ...flags } }                              bulk set / clear

function errorResponse(error: unknown, fallback: string) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof ContactFlagError) {
    return NextResponse.json({ code: "USER_MESSAGE", errorCode: error.code, message: CONTACT_FLAG_ERROR_MESSAGES[error.code] }, { status: CONTACT_FLAG_ERROR_STATUS[error.code], headers: { "Cache-Control": "no-store" } });
  }
  return serverError(fallback, error);
}

export async function contactFlagsCardResponse(request: Request, entityType: FlagEntityType, id: string) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json(await getContactFlagsCard(user as never, entityType, id), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error, "Failed to load the do-not-contact flags");
  }
}

export async function contactFlagsUpdateResponse(request: Request, entityType: FlagEntityType, id: string) {
  try {
    const user = await requireCurrentUser(request);
    await assertFlagEdit(user, entityType, [id]);
    const body = await request.json().catch(() => null);
    const result = await updateContactFlags(user as never, { entityType, ids: [id], changes: body, mode: "single" });
    return NextResponse.json({ ...result, card: await getContactFlagsCard(user as never, entityType, id) });
  } catch (error) {
    return errorResponse(error, "Failed to change the do-not-contact flags");
  }
}

export async function contactFlagsBulkResponse(request: Request, entityType: FlagEntityType) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => null);
    await assertFlagEdit(user, entityType, body?.ids);
    return NextResponse.json(await updateContactFlags(user as never, { entityType, ids: body?.ids, changes: body?.changes, mode: "bulk" }));
  } catch (error) {
    return errorResponse(error, "Failed to change the do-not-contact flags");
  }
}
