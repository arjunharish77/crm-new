import { readPublishedBrandAsset } from "@/lib/server/tenant-branding-read";
import { brandingError } from "@/lib/server/tenant-branding-http";

export async function GET(_request: Request, { params }: { params: Promise<{ publicKey: string; fileId: string }> }) {
  try {
    const { publicKey, fileId } = await params;
    const bytes = await readPublishedBrandAsset(publicKey, fileId);
    if (!bytes) return new Response(null, { status: 404 });
    return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "image/png", "Content-Disposition": "inline", "Cache-Control": "public, max-age=60", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" } });
  } catch (error) { return brandingError(error); }
}
