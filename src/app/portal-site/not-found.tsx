import { PortalVisitor } from "@/components/portal-site/visitor";
import { showPage } from "@/lib/server/portals/render";

/** The portal's own "page not found" page; without one, a plain sentence that says nothing about the CRM. */
export default async function PortalNotFound() {
  const shown = await showPage("not-found-page/not-found-page", "");
  if (shown.kind === "PAGE") return <PortalVisitor page={shown.data} base="" />;
  // A plain link on purpose: the first page is loaded afresh, by the portal's own rules.
  /* eslint-disable @next/next/no-html-link-for-pages */
  return (
    <main style={{ minHeight: "100dvh", display: "grid", placeItems: "center", padding: 24, textAlign: "center", fontFamily: "system-ui, sans-serif", background: "#fff", color: "#1f2328" }}>
      <div><h1 style={{ fontSize: 22, fontWeight: 600, marginBottom: 8 }}>This page isn&apos;t here</h1><p>The address may be old or mistyped.</p><p style={{ marginTop: 16 }}><a href="/" style={{ textDecoration: "underline" }}>Go to the first page</a></p></div>
    </main>
  );
}
