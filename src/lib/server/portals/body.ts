import { readAtMost } from "@/lib/server/read-at-most";
import { PortalError } from "./errors";

// What a request brings, read with a limit while it arrives: a body that is too large is dropped, not stored first.

export async function jsonBody(request: Request, maxBytes = 256 * 1024): Promise<unknown> {
  const text = await readAtMost(request, maxBytes);
  if (text === null) throw new PortalError("This is too large to save.", 413);
  try { return text ? JSON.parse(text) : null; } catch { return null; }
}

export type UploadedForm = { bytes: Buffer; fileName: string; get: (name: string) => string | null };
/** One file and its short fields, from a form of a page or an app. */
export async function fileBody(request: Request, maxMb: number): Promise<UploadedForm> {
  const type = request.headers.get("content-type") ?? "", most = maxMb * 1024 * 1024 + 64 * 1024;
  const tooLarge = () => new PortalError(`This file is larger than ${maxMb} MB.`, 413, { code: "TOO_LARGE" });
  if (!type.toLowerCase().startsWith("multipart/form-data")) throw new PortalError("Choose a file to upload.");
  if (Number(request.headers.get("content-length") ?? 0) > most) throw tooLarge();
  const reader = request.body?.getReader(), parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = await reader?.read();
    if (!next || next.done) break;
    size += next.value.byteLength;
    if (size > most) { await reader!.cancel().catch(() => undefined); throw tooLarge(); }
    parts.push(next.value);
  }
  const form = await new Response(new Uint8Array(Buffer.concat(parts)), { headers: { "Content-Type": type } }).formData().catch(() => null);
  const file = form?.get("file");
  if (!form || !file || typeof file === "string" || !file.size) throw new PortalError("Choose a file to upload.");
  if (file.size > maxMb * 1024 * 1024) throw tooLarge();
  return { bytes: Buffer.from(await file.arrayBuffer()), fileName: file.name || "file", get: (name) => { const value = form.get(name); return typeof value === "string" ? value.slice(0, 500) : null; } };
}
