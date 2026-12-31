import { z } from "zod";
import { ALERT_KINDS } from "@/lib/alerts/kinds";
import { describeDevice } from "@/lib/display/device";
import { AlertsError, saveDevice } from "@/lib/server/push/devices";
import { alertsRoute, answer } from "@/lib/server/push/http";

const input = z.object({
  subscription: z.object({ endpoint: z.string().max(2000), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) }),
  /** Left out by the browser itself when its address changed: what was chosen stays. */
  kinds: z.array(z.enum(ALERT_KINDS)).min(1).max(ALERT_KINDS.length).optional(),
  oldEndpoint: z.string().max(2000).nullish(),
}).strict();

/** Alerts on, for the browser that asks. */
export const POST = (request: Request) => alertsRoute(request, async (user, body) => {
  const parsed = input.safeParse(body);
  if (!parsed.success) throw new AlertsError("Alerts can't be switched on in this browser.");
  const { subscription, kinds, oldEndpoint } = parsed.data;
  return answer({ id: await saveDevice(user, { ...subscription, kinds: kinds && [...new Set(kinds)], oldEndpoint, name: describeDevice(request.headers.get("user-agent")) }) });
});
