import { NextResponse } from "next/server";
import { z } from "zod";
import { requireTenantAdmin } from "@/lib/server/auth";
import { CaptureSettingsError, captureSettingsPage, saveCaptureSettings } from "@/lib/server/capture/settings";
import { badRequest, conflict, forbidden, serverError, unauthorized } from "@/lib/server/http";

// Settings › Integrations › Capture rules: what happens to a lead or opportunity that is pushed into the CRM.

function fail(error: unknown) {
  if (error instanceof CaptureSettingsError) return badRequest(error.message);
  const message = error instanceof Error ? error.message : "";
  if (message === "UNAUTHORIZED") return unauthorized();
  if (message === "FORBIDDEN") return forbidden();
  if (message === "CAPTURE_SETTINGS_STALE") return conflict("Somebody else changed these rules. Reload the page, then make your change again.");
  return serverError("The capture rules couldn't be loaded or saved", error);
}

export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Select a workspace first");
    return NextResponse.json(await captureSettingsPage(user.tenantId));
  } catch (error) { return fail(error); }
}

const input = z.object({ settings: z.unknown(), version: z.number().int().min(0) }).strict();
export async function PUT(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Select a workspace first");
    const parsed = input.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return badRequest("These settings can't be saved.");
    return NextResponse.json(await saveCaptureSettings({ ...user, tenantId: user.tenantId }, parsed.data.settings, parsed.data.version));
  } catch (error) { return fail(error); }
}
