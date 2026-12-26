import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";
import { createTemplate, createTemplateFromForm } from "@/lib/server/whatsapp/templates";

type Params = { params: Promise<{ id: string }> };

// A template written in the CRM: checked here, sent to Meta for review, then kept like a synced one.
// With a picture, video or file on top the request is a form: the draft, and the sample file Meta reviews it with.
export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to send the WhatsApp template to Meta", async (user) => {
  const id = (await params).id;
  if (/^multipart\/form-data/i.test(request.headers.get("content-type") ?? "")) {
    const length = Number(request.headers.get("content-length") ?? "");
    return createTemplateFromForm(user, id, () => request.formData(), Number.isFinite(length) && length > 0 ? length : null);
  }
  return createTemplate(user, id, await readJson(request));
});
