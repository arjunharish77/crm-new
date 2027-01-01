import { createHash } from "crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import {
  adminCookieOptions,
  adminSessionCookieName,
  createAdminSessionToken,
  findCmsUserByEmail,
  isAdminTwoFactorRequired,
} from "@/lib/admin-auth";
import { query } from "@/lib/db";
import { createOtp, hashOtp } from "@/lib/otp";
import { MAX_PASSWORD_LENGTH, verifyPassword } from "@/lib/password";
import { checkRateLimit, clientIp } from "@/lib/rate-limit";
import { readJsonAtMost, tooLargeResponse } from "@/lib/read-at-most";
import { sendOtpEmail } from "@/lib/zeptomail";

const schema = z.object({
  email: z.string().trim().max(254).email(),
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});

export async function POST(request: Request) {
  // WEB-01 (audit of January 2027): the visitor's address is counted on its own, before the body is
  // read, so a new email with every request is no way around the limit.
  const ip = clientIp(request);
  if (!checkRateLimit("admin-login-ip", ip, 20, 15 * 60 * 1000).allowed) {
    return NextResponse.json({ error: "Too many login attempts. Please try again later." }, { status: 429 });
  }
  const { tooLarge, body } = await readJsonAtMost(request);
  if (tooLarge) return tooLargeResponse();
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid login details" }, { status: 400 });
  }

  // F26 fix (WP16): unthrottled password guessing against a known admin email -- 10 attempts per
  // 15 minutes per IP+email pair is enough for a real admin who mistypes a password a few times,
  // tight enough to make brute-forcing impractical.
  // The email is kept in memory only as a hash.
  const emailHash = createHash("sha256").update(parsed.data.email.toLowerCase()).digest("hex");
  const limit = checkRateLimit("admin-login", `${ip}:${emailHash}`, 10, 15 * 60 * 1000);
  if (!limit.allowed) {
    return NextResponse.json({ error: "Too many login attempts. Please try again later." }, { status: 429 });
  }

  const user = await findCmsUserByEmail(parsed.data.email);
  if (!user || !verifyPassword(parsed.data.password, user.password_hash)) {
    await query(
      `insert into cms_audit_log (action, entity_type, metadata)
       values ('CMS_LOGIN_FAILED', 'cms_user', $1)`,
      [{ email: parsed.data.email.toLowerCase().slice(0, 100) }],
    );
    return NextResponse.json({ error: "Invalid email or password" }, { status: 401 });
  }

  if (!(await isAdminTwoFactorRequired(user))) {
    const response = NextResponse.json({ ok: true, requiresOtp: false });
    response.cookies.set(
      adminSessionCookieName,
      createAdminSessionToken({ userId: user.id, email: user.email, role: user.role }),
      adminCookieOptions(),
    );
    await query(
      `insert into cms_audit_log (user_id, action, entity_type, entity_id, metadata)
       values ($1, 'CMS_LOGIN_SUCCESS', 'cms_user', $2, $3)`,
      [user.id, user.id, { twoFactor: false }],
    );
    return response;
  }

  // Stored first, then emailed, so an emailed code always works; removed again if sending fails.
  const otp = createOtp();
  const stored = await query<{ id: string }>(
    `insert into otp_request (
       cms_user_id, channel, purpose, target, otp_hash, expires_at, provider, provider_status
     )
     values ($1, 'EMAIL', 'ADMIN_2FA', $2, $3, now() + interval '10 minutes', 'zeptomail', 'SENDING')
     returning id`,
    [user.id, user.email, hashOtp(otp)],
  );
  const result = await sendOtpEmail({
    toEmail: user.email,
    toName: user.name,
    otp,
    purpose: "admin",
  }).catch(() => ({ ok: false, status: 0 }));
  if (result.ok) await query("update otp_request set provider_status=$2 where id=$1", [stored.rows[0].id, String(result.status)]);
  else await query("delete from otp_request where id=$1", [stored.rows[0].id]);

  await query(
    `insert into cms_audit_log (user_id, action, entity_type, entity_id, metadata)
     values ($1, 'CMS_ADMIN_OTP_SENT', 'cms_user', $2, $3)`,
    [user.id, user.id, { provider: "zeptomail", status: result.status }],
  );

  return NextResponse.json({
    ok: result.ok,
    requiresOtp: true,
    email: user.email.replace(/^(.{2}).*(@.*)$/, "$1***$2"),
  });
}
