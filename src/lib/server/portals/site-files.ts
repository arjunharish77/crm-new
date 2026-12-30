import type { PortalDocument } from "@/lib/portals/document";
import { assetBytes, assetResponse } from "./assets";
import { PortalError } from "./errors";
import { programmes } from "./catalogue";
import type { SiteContext } from "./site";

// The files of a portal's own address: its pictures and fonts, and what search engines ask for.

const used = new WeakMap<PortalDocument, Set<string>>();
/** Every word of the version that could name a file: a file that is only in the draft isn't for the world yet. */
function wordsOf(document: PortalDocument): Set<string> {
  let words = used.get(document);
  if (!words) used.set(document, words = new Set(JSON.stringify(document).match(/[A-Za-z0-9_-]{8,64}/g) ?? []));
  return words;
}
export async function siteAsset(site: SiteContext, assetId: string): Promise<Response> {
  if (!wordsOf(site.document).has(assetId)) throw new PortalError("This file isn't there.", 404);
  // A file never changes under its number, so a browser can keep it.
  return assetResponse(await assetBytes(site.tenantId, site.portalId, assetId, { deletedToo: true }), "public, max-age=31536000, immutable");
}
export async function siteFavicon(site: SiteContext): Promise<Response> {
  const id = site.document.site.faviconId;
  if (!id) return new Response(null, { status: 204, headers: { "Cache-Control": "public, max-age=3600" } });
  const file = await siteAsset(site, id);
  file.headers.set("Cache-Control", "public, max-age=3600");
  return file;
}

const text = (body: string, type: string) => new Response(body, { headers: { "Content-Type": `${type}; charset=utf-8`, "Cache-Control": "public, max-age=600", "X-Content-Type-Options": "nosniff" } });
export const siteRobots = (site: SiteContext) => text(site.isTest ? "User-agent: *\nDisallow: /\n" : `User-agent: *\nDisallow: /api/\nDisallow: /pay/\nDisallow: /start\nDisallow: /signout\nSitemap: ${site.origin}/sitemap.xml\n`, "text/plain");
export async function siteSitemap(site: SiteContext): Promise<Response> {
  const { document } = site, open = site.isTest ? [] : document.pages.filter((page) => !page.noindex && (page.kind === "PUBLIC" || page.kind === "LANDING"));
  const each = open.filter((page) => page.param === "programme"), list = each.length ? await programmes(site) : [];
  const paths = [...open.filter((page) => !page.param).map((page) => page.path), ...each.flatMap((page) => list.map((programme) => `${page.path}/${programme.id}`))];
  const safe = (value: string) => value.replace(/[<>&'"]/g, (sign) => `&#${sign.charCodeAt(0)};`);
  return text(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths.slice(0, 5000).map((path) => `  <url><loc>${safe(`${site.origin}/${path}`)}</loc></url>`).join("\n")}\n</urlset>\n`, "application/xml");
}
