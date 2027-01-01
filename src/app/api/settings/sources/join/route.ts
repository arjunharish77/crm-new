import { z } from "zod";
import { sourcesAdmin } from "@/lib/server/source-admin";
import { joinSources, previewSourceJoin } from "@/lib/server/source-names";
import { route } from "@/lib/server/route";

// `preview`: what joining would do; nothing changes. Otherwise it joins, or goes on with a join: sent again while
// `left` is more than 0.
const input = z.object({ from: z.string().min(1).max(1000), into: z.string().min(1).max(1000), preview: z.boolean().default(false) }).strict();
export const POST = route({ guard: sourcesAdmin, workspace: true, body: input, failed: "The sources couldn't be joined" },
  ({ user, body }) => (body.preview ? previewSourceJoin(user, body.from, body.into) : joinSources(user, body.from, body.into)));
