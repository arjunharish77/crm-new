import { ownFile, removeFile } from "@/lib/server/portals/files";
import { personRoute } from "@/lib/server/portals/site-http";

export const GET = personRoute(async ({ site, account, params }) => ownFile(site, account, params.id, params.fileId));
export const DELETE = personRoute(async ({ site, account, params }) => { await removeFile(site, account, params.id, params.fileId); });
