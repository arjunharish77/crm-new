import { NextResponse } from "next/server";
import { MAX_ASSET_MB, uploadThroughLink } from "@/lib/server/portals/assets";
import { fileBody } from "@/lib/server/portals/body";
import { PortalError, siteErrorResponse } from "@/lib/server/portals/errors";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { checkRateLimit } from "@/lib/server/rate-limit";

// A drop box for the pictures of a portal: a link that works for an hour, made in the builder or by an AI app. The
// link is the only key; it can add files to one portal and nothing else.
export async function POST(request: Request, { params }: { params: Promise<{ token: string }> }) {
  try {
    const limit = await checkRateLimit({ key: `portal-upload:${clientIpFromHeaders(request.headers)}`, limit: 60, windowSeconds: 600 });
    if (!limit.allowed) throw new PortalError("Too many uploads. Wait a few minutes.", 429);
    const { bytes, fileName, get } = await fileBody(request, MAX_ASSET_MB);
    return NextResponse.json(await uploadThroughLink((await params).token, { bytes, fileName, kind: get("kind") ?? undefined, alt: get("alt") ?? undefined, name: get("name") ?? undefined }), { status: 201 });
  } catch (error) {
    return siteErrorResponse(error);
  }
}
