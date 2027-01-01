import { NextResponse } from "next/server";
import { notFound } from "@/lib/server/http";
import { route } from "@/lib/server/route";
import { TargetError } from "@/lib/server/targets/errors";
import { isDay, TARGET_PERIODS, type TargetPeriodType } from "@/lib/targets";

/** One way to answer for every target route: a TargetError is shown as it is, beside the part of the form it is about. */
export function targetAnswer(request: Request, work: () => Promise<unknown>, failed: string): Promise<Response> {
  return route({ failed, onError: targetFailed }, work)(request);
}
function targetFailed(error: unknown) {
  if (error instanceof TargetError) return NextResponse.json({ code: "USER_MESSAGE", message: error.message, part: error.part }, { status: error.status });
  return error instanceof Error && error.message === "TENANT_CONTEXT_REQUIRED" ? notFound("Open a workspace first") : null;
}

export async function bodyOf(request: Request): Promise<any> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") throw new TargetError("Nothing was sent. Try again.");
  return body;
}

export const periodOf = (value: unknown): TargetPeriodType | null => (TARGET_PERIODS.find((type) => type === value) ?? null);
export const dayOf = (value: unknown): string | null => (isDay(value) ? value : null);
