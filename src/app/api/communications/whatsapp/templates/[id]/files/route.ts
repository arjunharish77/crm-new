import { fileResponse } from "@/lib/server/whatsapp/file-response";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { readTemplateFile } from "@/lib/server/whatsapp/template-files";
import { saveTemplateFile } from "@/lib/server/whatsapp/templates";

type Params = { params: Promise<{ id: string }> };

// The default picture, video or file of a template's heading or of a carousel's card (W15).
// GET ?key=header.media: the file, for people who can use WhatsApp. POST (a form with "key" and "file"): an admin sets it.
export const GET = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to open the template's file", async (user) => {
  // The access check comes first (inside); a missing or unknown blank is "not found".
  const key = new URL(request.url).searchParams.get("key") ?? "";
  return fileResponse(request, await readTemplateFile(user, (await params).id, key.slice(0, 120)));
});

export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to save the template's file", async (user) => saveTemplateFile(user, (await params).id, await request.formData().catch(() => null)));
