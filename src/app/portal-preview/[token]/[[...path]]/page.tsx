import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PortalVisitor } from "@/components/portal-site/visitor";
import { showPreview } from "@/lib/server/portals/render";

// The private preview of a portal: a draft or a version, for whoever got the link. It works for two days; buttons and
// forms show, nothing is sent.
export const dynamic = "force-dynamic";

type Props = { params: Promise<{ token: string; path?: string[] }>; searchParams: Promise<Record<string, string | string[] | undefined>> };
async function preview({ params, searchParams }: Props) {
  const { token, path = [] } = await params, search = new URLSearchParams();
  for (const [key, value] of Object.entries(await searchParams)) if (typeof value === "string") search.set(key, value.slice(0, 500));
  return { token, shown: await showPreview(token, path.join("/"), search.toString()) };
}
export async function generateMetadata(props: Props): Promise<Metadata> {
  const { shown } = await preview(props);
  return { title: { absolute: shown ? `Preview: ${shown.title} | ${shown.portal}` : "Preview not available" }, description: null, robots: { index: false, follow: false }, referrer: "no-referrer", manifest: null, openGraph: null, twitter: null, icons: { icon: [{ url: "data:," }], apple: [] } };
}

export default async function PortalPreviewPage(props: Props) {
  const { token, shown } = await preview(props);
  if (!shown) notFound();
  return (
    <>
      <p role="note" style={{ padding: "6px 16px", fontSize: 13, textAlign: "center", background: "#1f2937", color: "#fff", fontFamily: "system-ui, sans-serif" }}>Preview of {shown.isDraft ? "the draft" : "one version"}. Nothing you fill in here is sent.</p>
      <PortalVisitor page={shown.data} base={`/portal-preview/${token}`} assetBase={`/api/public/portal-preview/${token}/assets`} />
    </>
  );
}
