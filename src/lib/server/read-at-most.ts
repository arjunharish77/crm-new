import { NextResponse } from "next/server";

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
      // Not waited for: on a cloned body it ends only when the other half is given up too.
      void reader.cancel().catch(() => undefined);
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

/**
 * A JSON body of at most `maxBytes`. Too large (stated in Content-Length, or found while reading): `tooLarge`,
 * and the rest is not read. Not JSON, or no body: `body` is null, as `request.json().catch(() => null)` gave.
 * Every route that can be called without a staff sign-in reads its body through this file
 * (tests/no-bare-body-read.test.ts).
 */
export async function readJsonAtMost(request: Request, maxBytes: number): Promise<{ tooLarge: boolean; body: any }> {
  const text = await readAtMost(request, maxBytes);
  if (text === null) return { tooLarge: true, body: null };
  try { return { tooLarge: false, body: text ? JSON.parse(text) : null }; } catch { return { tooLarge: false, body: null }; }
}

/** One record sent with an API key or by an installed app (api/v1), read before the key is checked. */
export const API_RECORD_BODY_BYTES = 256 * 1024;

/** The answer to a body over the limit. */
export function tooLargeResponse() {
  return NextResponse.json({ message: "This request is too large." }, { status: 413 });
}
