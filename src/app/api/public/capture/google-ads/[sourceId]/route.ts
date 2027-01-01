import { after, NextResponse } from "next/server";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { googleLead } from "@/lib/capture/google-lead";
import { keep, processNow } from "@/lib/server/capture/intake";
import { sourceBySender } from "@/lib/server/capture/sources";
import { serverError, tooManyRequests } from "@/lib/server/http";
import { webhookGate } from "@/lib/server/rate-limit-keys";
import { readAtMost } from "@/lib/server/read-at-most";

// Where Google Ads posts each lead of a lead form. The key in the body is what proves the sender; an unknown address and
// a wrong key get the same answer. The lead is kept before Google is told, so a fault later is ours to mend. Google
// tries again only after a 5xx answer.
const SOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const refused = () => NextResponse.json({ message: "Unknown address or wrong key" }, { status: 403 });

export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  try {
    const { sourceId } = await params;
    const gate = await webhookGate("capture-google", sourceId, request, { accepted: 600, refused: 600 });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    if (!SOURCE_ID.test(sourceId)) return gate.refused(refused());
    const text = await readAtMost(request, 256 * 1024);
    if (text === null) return gate.refused(NextResponse.json({ message: "Too large" }, { status: 413 }));
    const lead = googleLead(text);
    if (!lead) return gate.refused(NextResponse.json({ message: "This isn't a lead of a lead form" }, { status: 400 }));
    const source = await sourceBySender("GOOGLE_ADS", sourceId, lead.key);
    if (!source) return gate.refused(refused());
    await gate.accepted();
    // Switched off: Google shows the answer in its own log and doesn't try again.
    if (!source.isActive) return NextResponse.json({ message: "This source is switched off" }, { status: 403 });
    const kept = await runInWorkspace(source.tenantId, () => keep(source, lead));
    if (!kept.repeat && kept.status === "WAITING") after(() => processNow(source.tenantId, kept.id).then(() => undefined, () => undefined));
    return NextResponse.json({});
  } catch (error) {
    return serverError("The lead couldn't be received", error);
  }
}
