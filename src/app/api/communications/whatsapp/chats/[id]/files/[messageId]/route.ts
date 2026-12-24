import { safeContentDispositionFilename } from "@/lib/server/http";
import { readChatFile } from "@/lib/server/whatsapp/files";
import { whatsAppRoute } from "@/lib/server/whatsapp/http";

type Params = { params: Promise<{ id: string; messageId: string }> };

// Photos, audio and video show in the chat; everything else is only ever a download.
export const GET = (request: Request, { params }: Params) => whatsAppRoute(request, "Failed to open the WhatsApp file", async (user) => {
  const { id, messageId } = await params;
  const { bytes, mimeType, fileName } = await readChatFile(user, id, messageId);
  const shown = /^(image|audio|video)\//.test(mimeType ?? "") && !new URL(request.url).searchParams.has("download");
  const headers: Record<string, string> = {
    "Content-Type": mimeType ?? "application/octet-stream", "Content-Disposition": `${shown ? "inline" : "attachment"}; filename="${safeContentDispositionFilename(fileName)}"`,
    "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Accept-Ranges": "bytes",
  };
  // Safari plays audio and video only when it can ask for a part of the file.
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "");
  if (range) {
    const start = Number(range[1]), end = Math.min(range[2] ? Number(range[2]) : bytes.length - 1, bytes.length - 1);
    if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${bytes.length}` } });
    return new Response(new Uint8Array(bytes.subarray(start, end + 1)), { status: 206, headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${bytes.length}`, "Content-Length": String(end - start + 1) } });
  }
  return new Response(new Uint8Array(bytes), { headers: { ...headers, "Content-Length": String(bytes.length) } });
});
