import { NextResponse } from "next/server";
import { z } from "zod";
import { pool } from "@/lib/db";
import { createOtp, hashOtp } from "@/lib/otp";
import { editToken, ownsLead, validOrigin } from "@/lib/lead-capture";
import { checkRateLimit, clientIp } from "@/lib/rate-limit";
import { readJsonAtMost, tooLargeResponse } from "@/lib/read-at-most";
import { sendOtpEmail } from "@/lib/zeptomail";

export async function POST(request: Request) {
  const token = editToken(request);
  if (!token || !validOrigin(request)) return NextResponse.json({ error: "Invalid form session." }, { status: 403 });
  const { tooLarge, body } = await readJsonAtMost(request);
  if (tooLarge) return tooLargeResponse();
  const parsed = z.object({ leadId: z.string().uuid() }).safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  if (!checkRateLimit("otp-send-ip", clientIp(request), 20, 600000).allowed || !checkRateLimit("otp-send-lead", parsed.data.leadId, 5, 600000).allowed)
    return NextResponse.json({ error: "Too many code requests. Try again later." }, { status: 429 });
  // The code is stored first, then emailed: an email that arrives always carries a code that
  // works. If the email can't be sent, the stored code is removed again so the learner can retry
  // straight away.
  const db = await pool.connect();
  let lead: { id: string; email: string; name: string } | undefined;
  let otpId: string | undefined;
  const otp = createOtp();
  try {
    await db.query("begin");
    const row = (await db.query("select * from lead_capture where id=$1 for update", [parsed.data.leadId])).rows[0];
    if (!row || !ownsLead(token, row)) { await db.query("rollback"); return NextResponse.json({ error: "Form session expired. Reopen the form." }, { status: 403 }); }
    if (!row.preferences_completed_at) { await db.query("rollback"); return NextResponse.json({ error: "Save your course preferences first." }, { status: 400 }); }
    const recent = await db.query("select id from otp_request where lead_capture_id=$1 and purpose='LEAD_VERIFY' and created_at > now()-interval '60 seconds'", [row.id]);
    if (recent.rowCount) { await db.query("rollback"); return NextResponse.json({ error: "Please wait a minute before requesting another code." }, { status: 429 }); }
    await db.query("delete from otp_request where lead_capture_id=$1 and purpose='LEAD_VERIFY'", [row.id]);
    otpId = (await db.query<{ id: string }>(`insert into otp_request (lead_capture_id,channel,purpose,target,otp_hash,expires_at,provider,provider_status)
      values ($1,'EMAIL','LEAD_VERIFY',$2,$3,now()+interval '10 minutes','zeptomail','SENDING') returning id`, [row.id, row.email, hashOtp(otp)])).rows[0].id;
    await db.query("commit");
    lead = row;
  } catch {
    await db.query("rollback").catch(() => {});
    db.release();
    return NextResponse.json({ error: "Your enquiry is saved. We couldn't prepare a code just now; please try again in a moment." }, { status: 503 });
  }
  try {
    const result = await sendOtpEmail({ toEmail: lead!.email, toName: lead!.name, otp, purpose: "lead" }).catch(() => ({ ok: false, status: 0 }));
    if (!result.ok) {
      await db.query("delete from otp_request where id=$1", [otpId]).catch(() => {});
      return NextResponse.json({ error: "Your enquiry is saved, but the verification email couldn't be sent. Please try again." }, { status: 502 });
    }
    await db.query("update otp_request set provider_status=$2 where id=$1", [otpId, String(result.status)]).catch(() => {});
    await db.query("insert into lead_event (lead_capture_id,event_type,metadata) values ($1,'EMAIL_OTP_SENT','{}'::jsonb)", [lead!.id]).catch(() => {});
    return NextResponse.json({ ok: true });
  } finally { db.release(); }
}
