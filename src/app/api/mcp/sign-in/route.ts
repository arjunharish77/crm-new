import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { badRequest, serverError, unauthorized } from "@/lib/server/http";
import { answerAllowScreen, readAllowScreen } from "@/lib/server/mcp/allow-screen";
import { readAtMost } from "@/lib/server/mcp/http";

// What the Allow screen (/oauth/authorize) shows, and its two buttons.
const MAX_BODY = 32_000;

function failed(error: unknown) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  return serverError("The AI app couldn't be connected", error);
}

export async function GET(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    return NextResponse.json(await readAllowScreen(user, new URL(request.url).searchParams), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failed(error);
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const body = await readAtMost(request, MAX_BODY).then((text) => JSON.parse(text ?? "null")).catch(() => null);
    if (typeof body?.query !== "string" || body.query.length > 8_000 || typeof body.allow !== "boolean") return badRequest("Choose Allow or Cancel");
    return NextResponse.json(await answerAllowScreen(user, new URLSearchParams(body.query), body.allow), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failed(error);
  }
}
