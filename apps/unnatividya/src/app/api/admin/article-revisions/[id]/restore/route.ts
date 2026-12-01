import { NextResponse } from "next/server";
import { z } from "zod";
import { articleWrite } from "@/lib/article-api";
import { restoreRevision } from "@/lib/article-revisions";

// Copy an earlier version into the article's draft (the open draft is kept in history). Nothing is
// published until Publish.
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return articleWrite(async (db, session) => {
    if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    const draft = await restoreRevision(db, session.userId, id);
    return NextResponse.json({ revisionId: draft.id });
  });
}
