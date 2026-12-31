import { z } from "zod";
import { ALERT_KINDS } from "@/lib/alerts/kinds";
import { userMessage } from "@/lib/server/http";
import { AlertsError, changeKinds, followSignIn, removeDevice } from "@/lib/server/push/devices";
import { alertsRoute, answer, GONE } from "@/lib/server/push/http";

type Context = { params: Promise<{ id: string }> };
/** `here`: the person signed in again on this device. */
const input = z.union([z.object({ kinds: z.array(z.enum(ALERT_KINDS)).min(1).max(ALERT_KINDS.length) }).strict(), z.object({ here: z.literal(true) }).strict()]);

export const PATCH = (request: Request, context: Context) => alertsRoute(request, async (user, body) => {
  const parsed = input.safeParse(body), { id } = await context.params;
  if (!parsed.success) throw new AlertsError("Choose at least one kind of alert, or switch alerts off.");
  const done = "here" in parsed.data ? await followSignIn(user, id) : await changeKinds(user, id, [...new Set(parsed.data.kinds)]);
  return done ? answer({ ok: true }) : userMessage(GONE, 404);
});

/** Somebody else's device reads as already gone. */
export const DELETE = (request: Request, context: Context) => alertsRoute(request, async (user) => (await removeDevice(user, (await context.params).id)) ? answer({ ok: true }) : userMessage(GONE, 404));
