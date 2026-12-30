import { programmes } from "@/lib/server/portals/catalogue";
import { openRoute } from "@/lib/server/portals/site-http";

export const GET = openRoute(async ({ site, url }) => {
  const id = url.searchParams.get("id")?.slice(0, 64);
  return { programmes: await programmes(site, id ? [id] : null) };
});
