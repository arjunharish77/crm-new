import { NextResponse } from "next/server";
import { recordFormProgressEvent } from "@/lib/server/crm";
import { withPublicFormContext } from "@/lib/server/public-form-context";
import { readJsonAtMost } from "@/lib/server/read-at-most";

// Fire-and-forget telemetry beacon (see public-form-renderer.tsx) -- always returns success
// even on a malformed/missing body so a lost beacon (very common with navigator.sendBeacon
// on page unload) never surfaces as a console error to a real visitor, and never leaks
// anything about whether the form/tenant actually exists.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ identifier: string }> }
) {
  const { identifier } = await params;
  // Three short values; a larger body is dropped and answered like a lost beacon.
  const { body } = await readJsonAtMost(request, 4096);
  if (body?.sessionId && body?.tabId) {
    await withPublicFormContext(identifier, () => recordFormProgressEvent(identifier, {
      sessionId: String(body.sessionId),
      tabId: String(body.tabId),
      tabIndex: Number(body.tabIndex) || 0,
    })).catch(() => undefined);
  }
  return NextResponse.json({ success: true });
}
