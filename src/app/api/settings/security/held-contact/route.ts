import { z } from "zod";
import { requireTenantAdmin } from "@/lib/server/auth";
import { checkInput } from "@/lib/server/check-input";
import { decideHeld, listHeld } from "@/lib/server/entry-held";
import { route } from "@/lib/server/route";

// Settings > Security & compliance > Held messages & calls: what waits above the daily number of public entries (ATK-03).
// Workspace admins only.
const filter = z.object({ kind: z.enum(["MESSAGE", "CALL"]).nullish(), source: z.enum(["FORM", "PORTAL"]).nullish(), sourceId: z.string().max(200).nullish() });
const asked = filter.extend({ page: z.coerce.number().int().min(1).max(100_000).catch(1), limit: z.coerce.number().int().min(1).max(100).catch(25) });

export const GET = route({ guard: requireTenantAdmin, workspace: true, failed: "The list couldn't be loaded" }, ({ request, user }) => {
  const { page, limit, ...wanted } = checkInput(asked, Object.fromEntries([...new URL(request.url).searchParams].filter(([, value]) => value)));
  return listHeld(user, wanted, page, limit);
});

const decision = z.enum(["RELEASE", "DROP"]);
const decide = z.union([
  z.strictObject({ decision, ids: z.array(z.string().min(1).max(200)).min(1).max(200) }),
  // All that fit the filter and were there when the list was read.
  z.strictObject({ decision, all: filter.extend({ until: z.iso.datetime() }) }),
]);
export const POST = route({ guard: requireTenantAdmin, workspace: true, body: decide, failed: "This couldn't be done" },
  ({ user, body }) => decideHeld(user, body.decision, "ids" in body ? { ids: body.ids } : { all: body.all }));
