import { NextResponse } from "next/server";
import { z } from "zod";
import { articleWrite } from "@/lib/article-api";
import { unscheduleRevision } from "@/lib/article-revisions";

const schema = z.object({ action: z.literal("UNSCHEDULE") }).strict();

// Unschedule: a scheduled revision becomes the article's draft again.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return articleWrite(async (db, session) => {
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!z.string().uuid().safeParse(id).success || !parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    await unscheduleRevision(db, session.userId, id);
    return NextResponse.json({ status: "DRAFT" });
  });
}
