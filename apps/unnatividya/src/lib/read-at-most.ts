import { NextResponse } from "next/server";

// Reading the body of a request that anyone can send (audit of January 2027, WEB-02). Plain
// `request.json()`, `.text()` and `.formData()` take in whatever arrives, so one very large body
// could stop the server. Every route open to a signed-out visitor reads through this file instead
// (checked by scripts/request-limits-smoke.mts).

// Every public form and the admin sign-in: their largest real body is under 2 KB.
export const PUBLIC_BODY_BYTES = 16 * 1024;

type Limited<T> = { tooLarge: boolean; body: T | null };

// Refused on the stated length, or as soon as more than `maxBytes` has arrived; the rest is not
// read. `body` is null when there is none, when it is too large, or when the connection broke.
async function readBytesAtMost(request: Request, maxBytes: number): Promise<Limited<Uint8Array<ArrayBuffer>>> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return { tooLarge: true, body: null };
  const reader = request.body?.getReader();
  if (!reader) return { tooLarge: false, body: null };
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return { tooLarge: true, body: null };
      }
      parts.push(value);
    }
  } catch {
    return { tooLarge: false, body: null };
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) { body.set(part, offset); offset += part.byteLength; }
  return { tooLarge: false, body };
}

export async function readTextAtMost(request: Request, maxBytes = PUBLIC_BODY_BYTES): Promise<Limited<string>> {
  const { tooLarge, body } = await readBytesAtMost(request, maxBytes);
  return { tooLarge, body: body && new TextDecoder().decode(body) };
}

// Not JSON: `body` is null, as `request.json().catch(() => null)` gave.
export async function readJsonAtMost(request: Request, maxBytes = PUBLIC_BODY_BYTES): Promise<Limited<unknown>> {
  const { tooLarge, body } = await readTextAtMost(request, maxBytes);
  try { return { tooLarge, body: body ? JSON.parse(body) : null }; } catch { return { tooLarge, body: null }; }
}

// Both form encodings (a mail program's one-click unsubscribe may use either).
export async function readFormAtMost(request: Request, maxBytes = PUBLIC_BODY_BYTES): Promise<Limited<FormData>> {
  const { tooLarge, body } = await readBytesAtMost(request, maxBytes);
  if (!body) return { tooLarge, body: null };
  const form = new Response(body, { headers: { "Content-Type": request.headers.get("content-type") ?? "" } });
  return { tooLarge, body: await form.formData().catch(() => null) };
}

export function tooLargeResponse() {
  return NextResponse.json({ error: "This request is too large." }, { status: 413 });
}
