import { WhatsAppError } from "@/lib/server/whatsapp/access";
import { readJson, whatsAppRoute } from "@/lib/server/whatsapp/http";
import { sendChatMessage } from "@/lib/server/whatsapp/messages";

type Params = { params: Promise<{ id: string }> };

/**
 * A template sent with a file the person chose for its heading comes as a form: the message as JSON text
 * in "message", and each file in "file:<blank>" ("file:header.media"). Everything else is plain JSON.
 */
async function readMessage(request: Request): Promise<{ message: unknown; files: Record<string, File> }> {
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) return { message: await readJson(request), files: {} };
  const form = await request.formData().catch(() => null);
  if (!form) throw new WhatsAppError("REQUEST_INVALID");
  let message: unknown = null;
  try { message = JSON.parse(String(form.get("message") ?? "")); } catch { message = null; }
  const files: Record<string, File> = {};
  for (const [name, value] of form.entries()) if (name.startsWith("file:") && value instanceof File && name.length <= 125) files[name.slice(5)] = value;
  return { message, files };
}

export const POST = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to send the WhatsApp message", async (user) => {
  const { message, files } = await readMessage(request);
  return sendChatMessage(user, (await params).id, message, files);
});
