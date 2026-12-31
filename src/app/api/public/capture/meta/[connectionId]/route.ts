import { after, NextResponse } from "next/server";
import { processMetaNews, receiveMetaHook, verifyMetaHook } from "@/lib/server/capture/meta";
import { serverError, tooManyRequests } from "@/lib/server/http";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { readBytesAtMost } from "@/lib/server/read-at-most";

// Where Meta says that a lead form was filled in, for one workspace's own app. The signature over the body proves the
// sender; an unknown connection and a wrong signature get the same answer. The lead itself is read after the answer.
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type Params = { params: Promise<{ connectionId: string }> };
const notFound = () => NextResponse.json({ message: "Not found" }, { status: 404 });

export async function GET(request: Request, { params }: Params) {
  try {
    const { connectionId } = await params;
    if (!ID.test(connectionId)) return notFound();
    const limit = await checkRateLimit({ key: `capture-meta-check:${connectionId}`, limit: 60, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many requests", limit.resetSeconds);
    const challenge = await verifyMetaHook(connectionId, new URL(request.url).searchParams);
    return challenge === null ? notFound() : new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  } catch (error) {
    return serverError("The address couldn't be checked", error);
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const { connectionId } = await params;
    if (!ID.test(connectionId)) return notFound();
    const limit = await checkRateLimit({ key: `capture-meta:${connectionId}`, limit: 1200, windowSeconds: 60 });
    if (!limit.allowed) return tooManyRequests("Too many requests", limit.resetSeconds);
    const raw = await readBytesAtMost(request, 1024 * 1024);
    if (raw === null) return NextResponse.json({ message: "Too large" }, { status: 413 });
    const received = await receiveMetaHook(connectionId, raw, request.headers.get("x-hub-signature-256"));
    if (!received) return notFound();
    if (received.eventIds.length) after(() => processMetaNews(received));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return serverError("The message couldn't be recorded", error);
  }
}
