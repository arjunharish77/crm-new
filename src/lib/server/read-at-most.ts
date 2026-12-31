/** The body, or null as soon as it is longer than allowed: a length that isn't stated is found out by reading. */
export async function readBytesAtMost(request: Request, maxBytes: number): Promise<Buffer | null> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts);
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    parts.push(value);
  }
}

/** The same as text. */
export async function readAtMost(request: Request, maxBytes: number): Promise<string | null> {
  const bytes = await readBytesAtMost(request, maxBytes);
  return bytes && bytes.toString("utf8");
}
