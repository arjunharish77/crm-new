import { siteAsset } from "@/lib/server/portals/site-files";
import { siteRoute } from "@/lib/server/portals/site-http";

/** A picture, font or document that the page the visitor sees really shows. */
export const GET = siteRoute(({ site, params }) => siteAsset(site, params.assetId), "files");
