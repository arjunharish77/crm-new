import { NextResponse } from "next/server";
import { draftMode } from "next/headers";
import { PREVIEW_COOKIE } from "@/lib/catalog-preview";
import { adminSessionCookieName, getAdminSession } from "@/lib/admin-auth";
import { query } from "@/lib/db";

export async function POST() {
  const session = await getAdminSession();
  if (session) {
    await query(
      `insert into cms_audit_log (user_id, action, entity_type, entity_id, metadata)
       values ($1, 'CMS_LOGOUT', 'cms_user', $2, '{}'::jsonb)`,
      [session.userId, session.userId],
    );
  }

  // Signing out also ends any CMS preview in this browser.
  (await draftMode()).disable();
  const response = NextResponse.json({ ok: true });
  response.cookies.delete(PREVIEW_COOKIE);
  response.cookies.set(adminSessionCookieName, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
  return response;
}
