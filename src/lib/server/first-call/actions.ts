import { z } from "zod";
import type { AcceptedCall, FirstCallView } from "@/lib/first-call/view";
import { portalInputError } from "@/lib/server/portals/errors";
import { assertStaff, type Staff } from "./access";
import { assertMayGive, assertMayStop, firstCallDetail } from "./list";
import { FirstCallError } from "./store";
import { acceptFirstCall, declineFirstCall, giveFirstCall, sawFirstCall, sayFirstCallResult, stopFirstCall } from "./offers";

// What the buttons do: one request with "do".

const id = z.string().min(1).max(64);
const actionInput = z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("ACCEPT") }), z.strictObject({ do: z.literal("DECLINE") }), z.strictObject({ do: z.literal("SEEN") }),
  z.strictObject({ do: z.literal("RESULT"), answered: z.boolean() }),
  z.strictObject({ do: z.literal("GIVE"), userId: id }), z.strictObject({ do: z.literal("STOP"), note: z.string().trim().max(300, "At most 300 characters").nullish() }),
]);

export async function doFirstCall(user: Staff, callId: string, raw: unknown): Promise<AcceptedCall | { ok: true }> {
  await assertStaff(user);
  const parsed = actionInput.safeParse(raw);
  if (!parsed.success) throw portalInputError(parsed.error, "This can't be done.");
  const input = parsed.data;
  if (input.do === "ACCEPT") {
    if (user.isImpersonating) throw new FirstCallError("You are signed in as somebody else. Only they can take their calls.", 403);
    const accepted = await acceptFirstCall(user, callId), call: FirstCallView | null = await firstCallDetail(user, callId).then((detail) => detail.call).catch(() => null);
    return { ...accepted, name: call?.person.name ?? "the student", phone: call?.phone ?? null, phoneHidden: call?.phoneHidden ?? false, canOpen: !!call?.leadId };
  }
  if (input.do === "DECLINE") await declineFirstCall(user, callId);
  else if (input.do === "SEEN") await sawFirstCall(user, callId);
  else if (input.do === "RESULT") await sayFirstCallResult(user, callId, input.answered, (await firstCallDetail(user, callId)).call.canManage);
  else if (input.do === "GIVE") { await assertMayGive(user, callId, input.userId); await giveFirstCall(user, callId, input.userId); }
  else { await assertMayStop(user, callId); await stopFirstCall(user, callId, input.note || null); }
  return { ok: true };
}
