import { fileResponse } from "@/lib/server/whatsapp/file-response";
import { readChatFile } from "@/lib/server/whatsapp/files";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";

type Params = { params: Promise<{ id: string; messageId: string }> };

// Photos, audio and video show in the chat; everything else is only ever a download.
// ?part=header.media (or card.0.header.media): the file a template message was sent with.
export const GET = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to open the WhatsApp file", async (user) => {
  const { id, messageId } = await params;
  const part = new URL(request.url).searchParams.get("part");
  return fileResponse(request, await readChatFile(user, id, messageId, part && part.length <= 120 ? part : null));
});
