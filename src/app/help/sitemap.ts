import type { MetadataRoute } from "next";
import { appBaseUrlString } from "@/lib/app-url";
import { helpArticles, sectionArticles } from "@/lib/help/content";
import { HELP_SECTIONS } from "@/lib/help/sections";

export const dynamic = "force-static";
export default function sitemap(): MetadataRoute.Sitemap {
  const base = `${appBaseUrlString()}/help`;
  return [base, ...HELP_SECTIONS.filter((section) => sectionArticles(section.slug).length).map((section) => `${base}/${section.slug}`), ...helpArticles().map((article) => `${base}/${article.path}`)].map((url) => ({ url }));
}
