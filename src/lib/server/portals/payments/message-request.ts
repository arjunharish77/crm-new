import { isGateway, type Gateway } from "@/lib/portals/payments";

const MOST = 512 * 1024;
/** The gateway named in the address and the body exactly as it came, read with a limit. Null: not something a gateway sends. */
export async function readGatewayMessage(request: Request, { provider, token }: { provider: string; token: string }): Promise<{ provider: Gateway; token: string; raw: Buffer } | null> {
  const name = provider.toUpperCase();
  if (provider !== provider.toLowerCase() || !isGateway(name) || !/^[A-Za-z0-9_-]{32,64}$/.test(token) || Number(request.headers.get("content-length")) > MOST) return null;
  const chunks: Uint8Array[] = [], reader = request.body?.getReader();
  let size = 0;
  for (;;) {
    const next = await reader?.read();
    if (!next || next.done) return { provider: name, token, raw: Buffer.concat(chunks) };
    size += next.value.byteLength;
    if (size > MOST) { await reader!.cancel().catch(() => undefined); return null; }
    chunks.push(next.value);
  }
}
