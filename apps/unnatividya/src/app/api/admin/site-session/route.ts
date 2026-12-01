import { NextResponse } from "next/server";
import { z } from "zod";
import { cmsWrite, readJson } from "@/lib/cms-api";
import { isSessionLabel } from "@/lib/session-label";
import { SESSION_SETTING_KEY } from "@/lib/site-session";

// Q12: the admission session shown across the site. Changed once, after fees and UGC-DEB status
// have been rechecked for the new session.
const schema = z.object({ session: z.string().trim().refine(isSessionLabel, "Use the form 2027-28.") }).strict();

export async function POST(request: Request) {
  return cmsWrite(async (db, session) => {
    const parsed = schema.safeParse(await readJson(request));
    if (!parsed.success) return NextResponse.json({ error: "Enter the session like 2027-28 (the second year follows the first)." }, { status: 400 });
    const previous = (await db.query<{ value: unknown }>("select value from site_setting where key=$1", [SESSION_SETTING_KEY])).rows[0]?.value ?? null;
    await db.query(`insert into site_setting (key, value, updated_at) values ($1, $2, now())
      on conflict (key) do update set value=excluded.value, updated_at=now()`, [SESSION_SETTING_KEY, JSON.stringify(parsed.data.session)]);
    await db.query("insert into cms_audit_log(user_id,action,entity_type,entity_id,metadata) values($1,'SITE_SESSION_CHANGED','site_setting',$2,$3)", [session.userId, SESSION_SETTING_KEY, { from: previous, to: parsed.data.session }]);
    return NextResponse.json({ session: parsed.data.session });
  });
}
