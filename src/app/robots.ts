import type { MetadataRoute } from "next";

import { appBaseUrlString } from "@/lib/app-url";
import { isHelpCentreVisible } from "@/lib/server/platform-settings";

export const dynamic = "force-dynamic";

// Only the help centre is for the public, and only while the Super Admin shows it. The CRM itself, its sign-in
// pages and people's forms stay out of search engines. A workspace's own address shows the same help pages;
// each names its page on the platform's address as the original (canonical), so only that one is listed.
export default async function robots(): Promise<MetadataRoute.Robots> {
  if (!(await isHelpCentreVisible())) return { rules: { userAgent: "*", disallow: "/" } };
  return {
    rules: {
      userAgent: "*",
      allow: ["/help", "/_next/static/"], // the second: how the help pages look
      disallow: "/",
    },
    sitemap: `${appBaseUrlString()}/help/sitemap.xml`,
  };
}
