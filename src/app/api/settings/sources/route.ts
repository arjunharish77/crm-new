import { z } from "zod";
import { MAX_SOURCE_NAME } from "@/lib/source-names";
import { sourcesAdmin } from "@/lib/server/source-admin";
import { addSourceName, listSourceNames, showSourceName } from "@/lib/server/source-names";
import { route } from "@/lib/server/route";

// Settings › Sources: the sources of this workspace's leads, and what an admin decided about them.
const frame = { guard: sourcesAdmin, workspace: true } as const;
const listed = async (user: { tenantId: string }) => ({ sources: await listSourceNames(user.tenantId) });

export const GET = route({ ...frame, failed: "The sources couldn't be loaded" }, ({ user }) => listed(user));

export const POST = route({ ...frame, body: z.object({ name: z.string().max(MAX_SOURCE_NAME * 2) }).strict(), failed: "The source couldn't be added" }, async ({ user, body }) => {
  await addSourceName(user, body.name);
  return listed(user);
});

export const PATCH = route({ ...frame, body: z.object({ key: z.string().min(1).max(1000), shown: z.boolean() }).strict(), failed: "The source couldn't be changed" }, async ({ user, body }) => {
  await showSourceName(user, body.key, body.shown);
  return listed(user);
});
