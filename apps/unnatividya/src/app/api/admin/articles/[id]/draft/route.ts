import { NextResponse } from "next/server";
import { z } from "zod";
import { articleWrite } from "@/lib/article-api";
import { discardDraft, parseContent, reasonSchema, saveDraft } from "@/lib/article-revisions";

const schema = z.object({ content: z.unknown(), reason: reasonSchema }).strict();

// Save (create or update) the article's draft. There is one draft per article.
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return articleWrite(async (db, session) => {
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!z.string().uuid().safeParse(id).success || !parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    const draft = await saveDraft(db, session.userId, id, parseContent(parsed.data.content), parsed.data.reason);
    return NextResponse.json({ revisionId: draft.id, updatedAt: draft.updated_at });
  });
}

// Discard the article's draft. It stays in the article's history.
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return articleWrite(async (db, session) => {
    if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    await discardDraft(db, session.userId, id);
    return NextResponse.json({ ok: true });
  });
}
