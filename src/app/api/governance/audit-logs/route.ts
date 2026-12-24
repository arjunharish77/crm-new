import { NextResponse } from "next/server";
import { createAuditLog, listAuditLogsForTenant } from "@/lib/server/crm";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { requireCurrentUser } from "@/lib/server/auth";
import { listAuditLogPage } from "@/lib/server/audit-log-list";

// Entity types this codebase's own AuditLog writers already tag privacy-relevant events with
// (export.ts, communications.ts, privacy-postgres.ts) -- an admin picking the "Privacy" quick
// filter previously had to already know to type e.g. COMMUNICATION_CONSENT into a free-text
// box; this is the one place that list is defined.
const PRIVACY_ENTITY_TYPES = ["EXPORT_REQUEST", "COMMUNICATION_CONSENT", "COMMUNICATION_SUPPRESSION", "PRIVACY_REQUEST"];
const list = (value: string | null) => (value ?? "").split(",").map((item) => item.trim()).filter(Boolean).slice(0, 50);

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const { searchParams } = new URL(request.url);
    const entityType = searchParams.get("entityType") ?? "";
    const entityId = searchParams.get("entityId") ?? "";
    const action = searchParams.get("action") ?? "";
    const category = searchParams.get("category") ?? "";
    const entityTypes = category === "privacy" ? PRIVACY_ENTITY_TYPES : undefined;
    const reviewStatus = searchParams.get("reviewStatus") ?? undefined;
    const flagged = searchParams.get("flagged") === "true";
    const legalHold = searchParams.get("legalHold") === "true";
    const dateFrom = searchParams.get("dateFrom") ?? undefined;
    const dateTo = searchParams.get("dateTo") ?? undefined;
    // "me" resolves to the caller's own id so a user can request their own activity without
    // needing to already know their own userId -- used by the new "My Activity" rollup view.
    const userIdParam = searchParams.get("userId") ?? undefined;
    // The workspace audit log is for admins. Everyone else sees only their own entries (My
    // account › My activity), whatever userId they ask for -- it used to return every entry.
    const isAdmin = !!(user.isTenantAdmin || user.isPlatformAdmin);
    const userId = !isAdmin ? user.id : userIdParam === "me" ? user.id : userIdParam;
    // The screens ask for one page at a time (?page=), with names; without it the answer is still
    // the plain list other callers use.
    if (searchParams.has("page")) {
      return NextResponse.json(await listAuditLogPage(user, {
        userId,
        // A pick-list choice can stand for more than one stored spelling ("LEAD,Lead").
        actions: list(action),
        entityTypes: entityTypes ?? list(entityType),
        reviewStatus,
        flagged,
        legalHold,
        dateFrom,
        dateBefore: searchParams.get("dateBefore") ?? undefined,
        page: Number(searchParams.get("page")) || 1,
        pageSize: Number(searchParams.get("limit")) || undefined,
      }));
    }
    const logs = await listAuditLogsForTenant(user, {
      entityType: entityTypes ? undefined : entityType,
      entityTypes,
      entityId,
      action,
      reviewStatus,
      flagged,
      legalHold,
      dateFrom,
      dateTo,
      userId,
    });
    return NextResponse.json(logs);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch audit logs", error);
  }
}

// Gap checklist Module 10's "user-level audit of productivity actions" item, "command
// execution" -- the one named category with genuinely zero coverage anywhere (the global
// command palette had no telemetry at all). Deliberately narrow: this endpoint can ONLY write
// entityType "COMMAND" (not an arbitrary audit-log-injection surface for any authenticated
// client) -- it's the client reporting its own already-performed action, same trust level as
// the client already has to actually perform that action in the first place.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const body = await request.json().catch(() => ({}));
    const commandId = typeof body?.commandId === "string" ? body.commandId.trim() : "";
    if (!commandId) return badRequest("commandId is required");
    await createAuditLog(user, "EXECUTE", "COMMAND", commandId, null, null, null);
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to record command execution", error);
  }
}
