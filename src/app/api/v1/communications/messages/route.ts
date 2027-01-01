import { ApiKeyAuthenticationError, hasApiKeyPermission, runApiKeyRequest } from "@/lib/server/api-keys";
import { apiKeyAuthErrorResponse, forbidden } from "@/lib/server/http";
import { readAtMost, tooLargeResponse } from "@/lib/server/read-at-most";
import { createSendIntent } from "@/lib/server/comm-send-intent";
import { sendIntentAccepted, sendIntentErrorResponse } from "@/lib/server/comm-send-intent-http";

// Communications P2 WP-J: send one email with a workspace API key (permission `communications.send`
// on the key, the workspace's API access feature and COMMUNICATIONS_EMAIL_API). Same guarded intent
// path as the UI; the workspace comes from the key, never from the body.
export async function POST(request: Request) {
  try {
    const url = new URL(request.url);
    const rawBody = await readAtMost(request, 1024 * 1024);
    if (rawBody === null) return tooLargeResponse();
    return await runApiKeyRequest(request, { method: "POST", path: url.pathname, rawBody }, async ({ apiKey, tenantId }) => {
      if (!hasApiKeyPermission(apiKey.permissions, "communications", "send")) return forbidden("This API key does not have permission to send email");
      const body = rawBody ? JSON.parse(rawBody) : {};
      return sendIntentAccepted(await createSendIntent("API", { kind: "API_KEY", tenantId, apiKeyId: apiKey.id }, body));
    });
  } catch (error) {
    if (error instanceof ApiKeyAuthenticationError) return apiKeyAuthErrorResponse(error.reason);
    return sendIntentErrorResponse(error, "Failed to send the email");
  }
}
