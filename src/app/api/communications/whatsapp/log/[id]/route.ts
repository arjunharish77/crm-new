import { whatsAppRoute } from "@/lib/server/whatsapp/http";
import { getMessageLogEntry } from "@/lib/server/whatsapp/message-log";

// One message opened from the WhatsApp log: its steps, why it failed, Meta's billing category and the message itself.
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return whatsAppRoute(request, "Failed to load the message", (user) => getMessageLogEntry(user, id));
}
