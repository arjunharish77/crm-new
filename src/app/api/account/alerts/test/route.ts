import { z } from "zod";
import { tooManyRequests, userMessage } from "@/lib/server/http";
import { alertsRoute, answer, GONE } from "@/lib/server/push/http";
import { sendTestPush } from "@/lib/server/push/send";
import { checkRateLimit } from "@/lib/server/rate-limit";

const input = z.object({ deviceId: z.string().min(1).max(100) }).strict();

/** "Send me a test alert", to one device of the person's own. */
export const POST = (request: Request) => alertsRoute(request, async (user, body) => {
  const parsed = input.safeParse(body);
  if (!parsed.success) return userMessage(GONE, 404);
  const limit = await checkRateLimit({ key: `alerts-test:${user.id}`, limit: 10, windowSeconds: 600 });
  if (!limit.allowed) return tooManyRequests("Wait a few minutes, then try again.", limit.resetSeconds);
  const outcome = await sendTestPush(user.tenantId, user.id, parsed.data.deviceId);
  if (outcome === "SENT") return answer({ ok: true });
  if (outcome === null) return userMessage(GONE, 404);
  if (outcome === "GONE") return userMessage("The browser has ended alerts on this device. Switch them on again.", 409);
  if (outcome === "TOO_MANY") return userMessage("This device has had many alerts in the last hour. Try again later.", 429);
  return userMessage("The test couldn't be sent. Try again in a few minutes.", 502);
});
