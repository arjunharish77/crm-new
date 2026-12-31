import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/server/auth";
import { forbidden, unauthorized } from "@/lib/server/http";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { readAtMost } from "@/lib/server/read-at-most";
import { assertStaff, isFirstCallAdmin, type Staff } from "./access";
import { FirstCallError } from "./store";

// What the routes of first calls have in common.

async function bodyOf(request: Request): Promise<unknown> {
  if (request.method === "GET" || request.method === "DELETE") return null;
  const text = await readAtMost(request, 128 * 1024);
  if (text === null) throw new FirstCallError("This is too large.", 413);
  try { return text ? JSON.parse(text) : null; } catch { throw new FirstCallError("This can't be read.", 400); }
}

/** `admin`: only for those who may change the Calling settings. */
export async function firstCallRoute(request: Request, run: (user: Staff, body: unknown) => Promise<unknown>, options: { admin?: boolean } = {}): Promise<NextResponse> {
  try {
    const user = (await getCurrentUser(request)) as unknown as Staff | null;
    if (!user) return unauthorized();
    await assertStaff(user);
    if (options.admin && !isFirstCallAdmin(user)) return forbidden();
    return NextResponse.json((await run(user, await bodyOf(request))) ?? { ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("MODULE_DISABLED")) return forbidden("Telephony isn't turned on for this workspace.");
    return portalErrorResponse(error, "The first calls couldn't be loaded or saved");
  }
}
