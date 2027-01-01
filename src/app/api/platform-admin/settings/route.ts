import { requirePlatformAdmin } from "@/lib/server/auth";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { userMessage } from "@/lib/server/http";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { getPlatformSettings, PlatformSettingsError, savePlatformSettings } from "@/lib/server/platform-settings";
import { route } from "@/lib/server/route";
import { assertNotImpersonating } from "@/lib/server/sessions";

async function admin(request: Request) {
  const user = await requirePlatformAdmin(request);
  assertNotImpersonating(user, "platform_settings");
  await requireSavedPlatformAdmin(user);
  return user;
}
const onError = (error: unknown) => (error instanceof PlatformSettingsError ? userMessage(error.message, error.status) : null);

export const GET = route({ guard: admin, failed: "Failed to load the platform settings", onError }, () => getPlatformSettings());

export const PUT = route({ guard: admin, body: "json", failed: "Failed to save the platform settings", onError }, ({ request, user, body }) =>
  savePlatformSettings(user, body, { requestId: request.headers.get("x-request-id"), sourceIp: clientIpFromHeaders(request.headers) }));
