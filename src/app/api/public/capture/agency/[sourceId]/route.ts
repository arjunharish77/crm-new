import { NextResponse } from "next/server";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { agencyAnswer, agencyBody } from "@/lib/server/capture/agency-system";
import { sourceBySender } from "@/lib/server/capture/sources";
import { serverError, tooManyRequests } from "@/lib/server/http";
import { checkRateLimit, clientIpFromRequest } from "@/lib/server/rate-limit";
import { readAtMost } from "@/lib/server/read-at-most";

// Where an agency's own system posts a lead: JSON or a form's fields, one lead at a time, with the source's key in a
// header (or in the body as `key`, for systems that can't set one). Never in the address, which ends up in logs.
const SOURCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const refused = () => NextResponse.json({ result: "REFUSED", message: "Unknown address or wrong key" }, { status: 401 });

export async function POST(request: Request, { params }: { params: Promise<{ sourceId: string }> }) {
  try {
    const { sourceId } = await params;
    if (!SOURCE_ID.test(sourceId)) return refused();
    const [all, here] = await Promise.all([
      checkRateLimit({ key: `capture-agency:${sourceId}`, limit: 300, windowSeconds: 60 }),
      checkRateLimit({ key: `capture-agency-ip:${clientIpFromRequest(request)}`, limit: 300, windowSeconds: 60 }),
    ]);
    if (!all.allowed || !here.allowed) return tooManyRequests("Too many requests", Math.max(all.resetSeconds, here.resetSeconds));
    const text = await readAtMost(request, 256 * 1024);
    if (text === null) return NextResponse.json({ result: "REFUSED", message: "Too large" }, { status: 413 });
    const body = agencyBody(text, request.headers);
    if (!body) return NextResponse.json({ result: "REFUSED", message: "Send one lead as JSON or as form fields" }, { status: 400 });
    const source = await sourceBySender("AGENCY", sourceId, body.key);
    if (!source) return refused();
    if (!source.isActive) return NextResponse.json({ result: "REFUSED", message: "This source is switched off" }, { status: 403 });
    const answer = await runInWorkspace(source.tenantId, () => agencyAnswer(source, body.values));
    return NextResponse.json(answer.body, { status: answer.status });
  } catch (error) {
    return serverError("The lead couldn't be received", error);
  }
}
