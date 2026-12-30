import { NextResponse } from "next/server";
import { canUseModule } from "@/lib/module-access";
import { requireInternalUser } from "@/lib/server/auth";
import { forbidden } from "@/lib/server/http";
import { portalChoices } from "@/lib/server/portals/automation-options";
import { portalErrorResponse } from "@/lib/server/portals/errors";

// The portals, forms and fees a portal trigger can be kept to.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    if (!canUseModule(user as never, "automations", "read")) return forbidden("Your role doesn't include Automations.");
    return NextResponse.json(await portalChoices(user));
  } catch (error) {
    return portalErrorResponse(error, "The portals couldn't be loaded. Try again.");
  }
}
