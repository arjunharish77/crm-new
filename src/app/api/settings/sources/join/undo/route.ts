import { z } from "zod";
import { sourcesAdmin } from "@/lib/server/source-admin";
import { undoSourceJoin } from "@/lib/server/source-names";
import { route } from "@/lib/server/route";

export const POST = route({ guard: sourcesAdmin, workspace: true, body: z.object({ joinId: z.string().min(1).max(100) }).strict(), failed: "This couldn't be undone" }, ({ user, body }) => undoSourceJoin(user, body.joinId));
