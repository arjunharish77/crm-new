import { NextResponse } from "next/server";
import { z } from "zod";
import { articleWrite } from "@/lib/article-api";
import { scheduleDraft } from "@/lib/article-revisions";

// Wave 5 C2: an exact instant (ISO 8601 with an offset); the form sends India time (+05:30).
const schema = z.object({ publishAt: z.string().datetime({ offset: true }), note: z.string().trim().max(2000).optional() }).strict();

// Schedule: the article's draft is published automatically at the chosen time.
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return articleWrite(async (db, session) => {
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!z.string().uuid().safeParse(id).success || !parsed.success) return NextResponse.json({ error: "Choose a valid date and time." }, { status: 400 });
    const revision = await scheduleDraft(db, session.userId, id, new Date(parsed.data.publishAt), parsed.data.note || "");
    return NextResponse.json({ revisionId: revision.id, status: "SCHEDULED", publishAt: new Date(parsed.data.publishAt).toISOString() });
  });
}
