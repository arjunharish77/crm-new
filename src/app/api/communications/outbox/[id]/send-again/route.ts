import { requireCurrentUser } from "@/lib/server/auth";
import { route } from "@/lib/server/route";
import { sendMessageAgain } from "@/lib/server/send-again";

/** A person looked at a message that waits for the provider's answer, and sends it again. */
export const POST = route(
  { guard: requireCurrentUser, workspace: true, params: ["id"], failed: "The message couldn't be sent again" },
  ({ user, params }) => sendMessageAgain(user as never, params.id),
);
