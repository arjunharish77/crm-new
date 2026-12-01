import { NextResponse } from "next/server";
import { z } from "zod";
import { articleWrite } from "@/lib/article-api";
import { publishDraft } from "@/lib/article-revisions";

// Publish: the article's draft goes live (or an unpublished article is published again).
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return articleWrite(async (db, session) => {
    if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    const draft = await publishDraft(db, session.userId, id);
    return NextResponse.json({ revisionId: draft?.id ?? null, status: "PUBLISHED" });
  });
}
