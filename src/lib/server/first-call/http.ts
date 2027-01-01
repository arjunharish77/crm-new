import { getCurrentUser } from "@/lib/server/auth";
import { forbidden } from "@/lib/server/http";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { route } from "@/lib/server/route";
import { assertStaff, isFirstCallAdmin, type Staff } from "./access";

// What the routes of first calls have in common.

const FAILED = "The first calls couldn't be loaded or saved";
const firstCallFailed = (error: unknown) =>
  error instanceof Error && error.message.startsWith("MODULE_DISABLED") ? forbidden("Telephony isn't turned on for this workspace.") : portalErrorResponse(error, FAILED);

/** `admin`: only for those who may change the Calling settings. */
export function firstCallRoute(request: Request, run: (user: Staff, body: unknown) => Promise<unknown>, options: { admin?: boolean } = {}): Promise<Response> {
  const guard = async () => {
    const user = (await getCurrentUser(request)) as unknown as Staff | null;
    if (!user) throw new Error("UNAUTHORIZED");
    await assertStaff(user);
    if (options.admin && !isFirstCallAdmin(user)) throw new Error("FORBIDDEN");
    return user;
  };
  return route({ guard, body: request.method === "DELETE" ? undefined : "json", maxBytes: 128 * 1024, words: { tooLarge: "This is too large." }, failed: FAILED, onError: firstCallFailed }, ({ user, body }) => run(user, body))(request);
}
