import { runInWorkspace } from "@/lib/db/tenant-context";
import { assetBytes, assetResponse, openLink } from "@/lib/server/portals/assets";
import { siteErrorResponse } from "@/lib/server/portals/errors";

/** Pictures and fonts of the private preview, for as long as its link works. */
export async function GET(_request: Request, { params }: { params: Promise<{ token: string; assetId: string }> }) {
  try {
    const { token, assetId } = await params, link = await openLink(token, "PREVIEW");
    return assetResponse(await runInWorkspace(link.tenantId, () => assetBytes(link.tenantId, link.portalId, assetId, { deletedToo: true })), "private, max-age=3600");
  } catch (error) {
    return siteErrorResponse(error);
  }
}
