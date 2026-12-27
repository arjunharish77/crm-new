import { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { getPlatformSettings, PlatformSettingsError, savePlatformSettings } from "@/lib/server/platform-settings";
import { assertNotImpersonating } from "@/lib/server/sessions";

const answer = (body: unknown) => NextResponse.json(body, { headers: { "Cache-Control": "no-store" } });

async function admin(request: Request) {
  const user = await requirePlatformAdmin(request);
  assertNotImpersonating(user, "platform_settings");
  await requireSavedPlatformAdmin(user);
  return user;
}
function failure(error: unknown, what: string) {
  if (error instanceof PlatformSettingsError) return userMessage(error.message, error.status);
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  return serverError(what, error);
}

export async function GET(request: Request) {
  try {
    await admin(request);
    return answer(await getPlatformSettings());
  } catch (error) { return failure(error, "Failed to load the platform settings"); }
}

export async function PUT(request: Request) {
  try {
    const user = await admin(request);
    return answer(await savePlatformSettings(user, await request.json().catch(() => null), { requestId: request.headers.get("x-request-id"), sourceIp: clientIpFromHeaders(request.headers) }));
  } catch (error) { return failure(error, "Failed to save the platform settings"); }
}
