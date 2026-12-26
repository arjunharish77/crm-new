import { NextResponse } from "next/server";
import { BULK_CHANGE_UNDO_DAYS, BULK_FIELD_BATCH, BULK_FIELD_TYPED_ABOVE, BULK_FIELD_UPDATE_MAX, type BulkFieldModule } from "@/lib/bulk-field-update";
import { requireCurrentUser } from "@/lib/server/auth";
import { applyBulkFieldUpdate, BulkFieldError, listBulkChanges, listBulkFieldChoices, mayRunQuietly, previewBulkFieldUpdate, undoBulkChange } from "@/lib/server/bulk-field-update";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { assertLeadAction, assertTypedAction } from "@/lib/server/template-access";

// Change one field on many records, with a preview and an undo (#275): the shared handling of
//   GET  /api/leads/bulk/field, /api/opportunities/bulk/field[?opportunityTypeId=]   the fields this person may change
//   POST the same paths, { field, value, ids, runId?, note?, quiet? }                    one batch of the change
//   POST …/bulk/field/preview, { field, value, selection, quiet? }                       what it would do; reads only
// `quiet` ("Don't run automations and webhooks for this change") is for workspace admins: anyone else is answered 403.
//   GET  …/bulk/field/changes                                                            the runs of the last 30 days
//   POST …/bulk/field/changes/{id}/undo                                                  the next batch of an undo
// The role's module level applies by the path (a POST needs "Create and edit"); record access, the
// permission template's Edit and the field permissions are checked for each record.

type CurrentUser = Awaited<ReturnType<typeof requireCurrentUser>>;

const NO_STORE = { headers: { "Cache-Control": "no-store" } };

/** The module is on, and the person may edit records of this kind at all. Per-type rules are checked per record. */
async function gate(user: CurrentUser, module: BulkFieldModule, typeId?: string | null) {
  if (module === "OPPORTUNITY") {
    await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
    if (typeId) await assertTypedAction(user, "opportunities", "edit", [typeId]);
  } else {
    assertLeadAction(user, "edit");
  }
}

function errorResponse(error: unknown, fallback: string) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof BulkFieldError) return NextResponse.json({ code: "USER_MESSAGE", message: error.message }, { status: error.status, ...NO_STORE });
  if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) return badRequest("Opportunities is not enabled for this workspace");
  return serverError(fallback, error);
}

const object = (value: unknown): Record<string, any> => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {});

export async function bulkFieldChoicesResponse(request: Request, module: BulkFieldModule) {
  try {
    const user = await requireCurrentUser(request);
    const typeId = module === "OPPORTUNITY" ? new URL(request.url).searchParams.get("opportunityTypeId") || null : null;
    await gate(user, module, typeId);
    return NextResponse.json({
      fields: await listBulkFieldChoices(user as never, module, typeId),
      max: BULK_FIELD_UPDATE_MAX,
      batch: BULK_FIELD_BATCH,
      typedAbove: BULK_FIELD_TYPED_ABOVE,
      undoDays: BULK_CHANGE_UNDO_DAYS,
      // Whether the window offers "Don't run automations and webhooks for this change" (workspace admins).
      canRunQuietly: mayRunQuietly(user as never),
    }, NO_STORE);
  } catch (error) {
    return errorResponse(error, "Failed to load the fields");
  }
}

export async function bulkFieldPreviewResponse(request: Request, module: BulkFieldModule) {
  try {
    const user = await requireCurrentUser(request);
    await gate(user, module);
    const body = object(await request.json().catch(() => null));
    return NextResponse.json(await previewBulkFieldUpdate(user as never, { module, field: body.field, value: body.value, selection: body.selection, quiet: body.quiet }), NO_STORE);
  } catch (error) {
    return errorResponse(error, "Failed to work out what would change");
  }
}

export async function bulkFieldApplyResponse(request: Request, module: BulkFieldModule) {
  try {
    const user = await requireCurrentUser(request);
    await gate(user, module);
    const body = object(await request.json().catch(() => null));
    return NextResponse.json(await applyBulkFieldUpdate(user as never, { module, field: body.field, value: body.value, ids: body.ids, runId: body.runId, note: body.note, quiet: body.quiet }), NO_STORE);
  } catch (error) {
    return errorResponse(error, "Failed to change the records");
  }
}

export async function bulkChangesResponse(request: Request, module: BulkFieldModule) {
  try {
    const user = await requireCurrentUser(request);
    if (module === "OPPORTUNITY") await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
    return NextResponse.json({ changes: await listBulkChanges(user as never, module), undoDays: BULK_CHANGE_UNDO_DAYS }, NO_STORE);
  } catch (error) {
    return errorResponse(error, "Failed to load the bulk changes");
  }
}

export async function bulkChangeUndoResponse(request: Request, module: BulkFieldModule, runId: string) {
  try {
    const user = await requireCurrentUser(request);
    await gate(user, module);
    return NextResponse.json(await undoBulkChange(user as never, module, runId), NO_STORE);
  } catch (error) {
    return errorResponse(error, "Failed to undo the change");
  }
}
