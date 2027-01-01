import { after, NextResponse } from "next/server";
import { processMetaNews, receiveMetaHook, verifyMetaHook } from "@/lib/server/capture/meta";
import { serverError, tooManyRequests } from "@/lib/server/http";
import { webhookGate } from "@/lib/server/rate-limit-keys";
import { readBytesAtMost } from "@/lib/server/read-at-most";

// Where Meta says that a lead form was filled in, for one workspace's own app. The signature over the body proves the
// sender; an unknown connection and a wrong signature get the same answer. The lead itself is read after the answer.
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Params = { params: Promise<{ connectionId: string }> };
const notFound = () => NextResponse.json({ message: "Not found" }, { status: 404 });

export async function GET(request: Request, { params }: Params) {
  try {
    const { connectionId } = await params;
    const gate = await webhookGate("capture-meta-check", connectionId, request, { accepted: 60, refused: 60 });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    if (!ID.test(connectionId)) return gate.refused(notFound());
    const challenge = await verifyMetaHook(connectionId, new URL(request.url).searchParams);
    if (challenge === null) return gate.refused(notFound());
    await gate.accepted();
    return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  } catch (error) {
    return serverError("The address couldn't be checked", error);
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const { connectionId } = await params;
    const gate = await webhookGate("capture-meta", connectionId, request, { accepted: 1200, refused: 1200 });
    if (gate.retryAfter) return tooManyRequests("Too many requests", gate.retryAfter);
    if (!ID.test(connectionId)) return gate.refused(notFound());
    const raw = await readBytesAtMost(request, 1024 * 1024);
    if (raw === null) return gate.refused(NextResponse.json({ message: "Too large" }, { status: 413 }));
    const received = await receiveMetaHook(connectionId, raw, request.headers.get("x-hub-signature-256"));
    if (!received) return gate.refused(notFound());
    await gate.accepted();
    if (received.eventIds.length) after(() => processMetaNews(received));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return serverError("The message couldn't be recorded", error);
  }
}
