import { reportFilePath } from "@/lib/report-file-path";

// The address in report emails sent before 24 Dec 2026. It used to hand out the file to anyone with
// the link; now it only leads to the file's page, which asks for sign-in (owner decision, "A").
// A relative address, so it stays on the host the person used.
export async function GET(_request: Request, { params }: { params: Promise<{ deliveryId: string }> }) {
  return new Response(null, { status: 303, headers: { Location: reportFilePath((await params).deliveryId), "Cache-Control": "no-store" } });
}
