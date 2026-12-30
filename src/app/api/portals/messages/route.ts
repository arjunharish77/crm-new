import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { jsonBody } from "@/lib/server/portals/body";
import { portalErrorResponse } from "@/lib/server/portals/errors";
import { conversation, listConversations, sendAnswer } from "@/lib/server/portals/staff";

export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    const search = new URL(request.url).searchParams, accountId = search.get("accountId");
    return NextResponse.json(accountId ? await conversation(user, accountId, search.get("submissionId") || null) : await listConversations(user, search));
  } catch (error) {
    return portalErrorResponse(error, "It couldn't be loaded. Try again.");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireInternalUser(request);
    return NextResponse.json(await sendAnswer(user, await jsonBody(request)));
  } catch (error) {
    return portalErrorResponse(error, "The answer couldn't be sent. Try again.");
  }
}
