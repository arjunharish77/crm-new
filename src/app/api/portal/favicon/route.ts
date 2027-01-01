import { siteFavicon } from "@/lib/server/portals/site-files";
import { siteRoute } from "@/lib/server/portals/site-http";

// By the address it is asked for: never made while building.
export const dynamic = "force-dynamic";
export const GET = siteRoute(({ site }) => siteFavicon(site), "files");
