import { NextResponse } from "next/server";
import { forbidden, notFound, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { TargetError } from "@/lib/server/targets/errors";
import { isDay, TARGET_PERIODS, type TargetPeriodType } from "@/lib/targets";

/** One way to answer for every target route: a TargetError is shown as it is, beside the part of the form it is about. */
export async function targetAnswer(work: () => Promise<unknown>, failed: string) {
  try {
    return NextResponse.json((await work()) ?? { ok: true });
  } catch (error) {
    if (error instanceof TargetError) {
      const answer = await userMessage(error.message, error.status).json();
      return NextResponse.json({ ...answer, part: error.part }, { status: error.status });
    }
    const code = error instanceof Error ? error.message : "";
    if (code === "UNAUTHORIZED") return unauthorized();
    if (code === "FORBIDDEN") return forbidden();
    if (code === "TENANT_CONTEXT_REQUIRED") return notFound("Open a workspace first");
    return serverError(failed, error);
  }
}

export async function bodyOf(request: Request): Promise<any> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") throw new TargetError("Nothing was sent. Try again.");
  return body;
}

export const periodOf = (value: unknown): TargetPeriodType | null => (TARGET_PERIODS.find((type) => type === value) ?? null);
export const dayOf = (value: unknown): string | null => (isDay(value) ? value : null);
