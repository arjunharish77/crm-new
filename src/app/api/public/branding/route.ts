import { NextResponse } from "next/server";
import { publicBrandingForRequest } from "@/lib/server/tenant-domain-host";
import { publicBranding } from "@/lib/server/tenant-branding-read";
import { isPlatformHostname, requestHostname } from "@/lib/server/tenant-branding-rules";
import { brandingError } from "@/lib/server/tenant-branding-http";

export async function GET(request: Request) {
  try {
    const row = await publicBrandingForRequest(request);
    return NextResponse.json(row ? publicBranding(row, !isPlatformHostname(requestHostname(request))) : null, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return brandingError(error); }
}
