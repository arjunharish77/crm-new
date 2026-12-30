import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { after } from "next/server";
import { PortalVisitor } from "@/components/portal-site/visitor";
import { countVisit, isMissing, pageMetadata, showPage } from "@/lib/server/portals/render";

// A page of a portal, on the portal's own address (the proxy sends it here). On any other address there is nothing.
export const dynamic = "force-dynamic";

type Props = { params: Promise<{ path?: string[] }>; searchParams: Promise<Record<string, string | string[] | undefined>> };
async function shownFor({ params, searchParams }: Props) {
  const { path = [] } = await params, search = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) if (typeof value === "string") search.set(key, value.slice(0, 500));
  let address = "";
  try { address = path.map(decodeURIComponent).join("/"); } catch { address = "%"; }
  return showPage(address, search.toString());
}
export async function generateMetadata(props: Props): Promise<Metadata> {
  return pageMetadata(await shownFor(props));
}

export default async function PortalSitePage(props: Props) {
  const shown = await shownFor(props);
  if (shown.kind === "GO") redirect(shown.to);
  if (shown.kind === "CLOSED") return <main style={{ minHeight: "100dvh", display: "grid", placeItems: "center", padding: 24, textAlign: "center", fontFamily: "system-ui, sans-serif", background: "#fff", color: "#1f2328" }}><p style={{ maxWidth: 480, fontSize: 18, lineHeight: 1.6 }}>{shown.text}</p></main>;
  if (shown.kind !== "PAGE" || isMissing(shown)) notFound();
  after(() => countVisit(shown));
  return <PortalVisitor page={shown.data} base="" />;
}
