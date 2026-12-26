import { safeContentDispositionFilename } from "@/lib/server/http";

type OpenedFile = { size: number; open: (range?: { start: number; end: number }) => Promise<ReadableStream<Uint8Array>>; mimeType: string | null; fileName: string };

/**
 * A private WhatsApp file as an answer. Photos, audio and video show in the page; everything else is only
 * ever a download. Safari plays audio and video only when it can ask for a part of the file.
 */
export async function fileResponse(request: Request, { size, open, mimeType, fileName }: OpenedFile): Promise<Response> {
  const shown = /^(image|audio|video)\//.test(mimeType ?? "") && !new URL(request.url).searchParams.has("download");
  const headers: Record<string, string> = {
    "Content-Type": mimeType ?? "application/octet-stream", "Content-Disposition": `${shown ? "inline" : "attachment"}; filename="${safeContentDispositionFilename(fileName)}"`,
    "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", "Accept-Ranges": "bytes",
  };
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "");
  if (range) {
    const start = Number(range[1]), end = Math.min(range[2] ? Number(range[2]) : size - 1, size - 1);
    if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
    return new Response(await open({ start, end }), { status: 206, headers: { ...headers, "Content-Range": `bytes ${start}-${end}/${size}`, "Content-Length": String(end - start + 1) } });
  }
  return new Response(await open(), { headers: { ...headers, "Content-Length": String(size) } });
}
