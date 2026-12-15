import { NextResponse } from "next/server";
import { tenantForCustomHost } from "@/lib/server/tenant-domain-host";
import { requestHostname } from "@/lib/server/tenant-branding-rules";

export async function GET(request: Request) {
  const row = await tenantForCustomHost(request);
  if (!row) return new Response(null, { status: 404 });
  return NextResponse.json({ publicKey: row.publicKey, hostname: requestHostname(request) }, { headers: { "Cache-Control": "no-store" } });
}
