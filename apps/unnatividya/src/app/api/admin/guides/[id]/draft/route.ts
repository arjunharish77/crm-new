import { NextResponse } from "next/server";
import { z } from "zod";
import { guideWrite } from "@/lib/guide-api";
import { discardGuideDraft, guideReasonSchema, saveGuideDraft } from "@/lib/guide-revisions";

const schema = z.object({ content: z.unknown(), reason: guideReasonSchema }).strict();

// Save (create or update) the guide's draft. There is one draft per guide.
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return guideWrite(async (db, session) => {
    const parsed = schema.safeParse(await request.json().catch(() => null));
    if (!z.string().uuid().safeParse(id).success || !parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    const draft = await saveGuideDraft(db, session.userId, id, parsed.data.content, parsed.data.reason);
    return NextResponse.json({ revisionId: draft.id, updatedAt: draft.updated_at });
  });
}

// Discard the guide's draft. It stays in the guide's history.
export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return guideWrite(async (db, session) => {
    if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
    await discardGuideDraft(db, session.userId, id);
    return NextResponse.json({ ok: true });
  });
}
