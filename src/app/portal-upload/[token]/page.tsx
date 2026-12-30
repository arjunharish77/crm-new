import type { Metadata } from "next";
import { UploadPage } from "./upload-page";

// Where somebody adds pictures, fonts and PDFs to one portal with a private link, without signing in. The link is the
// only key and works for an hour; the page itself knows nothing about the portal.
export const metadata: Metadata = { title: { absolute: "Add files" }, robots: { index: false, follow: false }, referrer: "no-referrer" };

export default async function PortalUploadPage({ params }: { params: Promise<{ token: string }> }) {
    return <UploadPage token={(await params).token} />;
}
