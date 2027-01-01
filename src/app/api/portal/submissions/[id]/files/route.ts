import { fileBody } from "@/lib/server/portals/body";
import { uploadFile } from "@/lib/server/portals/files";
import { personRoute, reply } from "@/lib/server/portals/site-http";

export const POST = personRoute(async ({ request, site, account, params }) => {
  const form = await fileBody(request, site.settings.uploads.maxMb);
  return reply({ file: await uploadFile(site, account, params.id, { fieldKey: form.get("fieldKey"), requestKey: form.get("requestKey"), fileName: form.fileName, bytes: form.bytes }) }, 201);
}, "uploads");
