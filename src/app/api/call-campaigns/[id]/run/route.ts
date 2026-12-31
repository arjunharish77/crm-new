import { NextResponse } from "next/server";
import { z } from "zod";
import { requireCurrentUser } from "@/lib/server/auth";
import { campaignRunStep } from "@/lib/server/campaign-dialler";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

const run = z.string().min(8).max(64);
const stepInput = z.discriminatedUnion("do", [
  z.strictObject({ do: z.literal("START"), run }), z.strictObject({ do: z.literal("NEXT"), run }), z.strictObject({ do: z.literal("OVER"), run }), z.strictObject({ do: z.literal("STOP"), run }),
  z.strictObject({ do: z.literal("LOOK"), run, without: z.boolean().optional() }), z.strictObject({ do: z.literal("CALL"), run, memberId: z.string().min(1).max(64) }),
]);

// One step of an agent's run through a campaign whose calls start, or whose next person opens, by itself.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireCurrentUser(request);
    if (!user.tenantId) return forbidden("Open a workspace first.");
    const input = stepInput.safeParse(await request.json().catch(() => null));
    if (!input.success) return badRequest("This can't be read.");
    const { run: runId, ...step } = input.data;
    return NextResponse.json(await campaignRunStep(user, (await params).id, runId, step), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden("You don't have permission to work this campaign");
    return serverError("The next call couldn't be loaded", error);
  }
}
