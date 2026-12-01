type SendOtpEmailInput = {
  toEmail: string;
  toName: string;
  otp: string;
  purpose: "lead" | "admin";
};

export async function sendOtpEmail(input: SendOtpEmailInput) {
  const subject =
    input.purpose === "admin"
      ? "Your Unnati Vidya admin login code"
      : "Your Unnati Vidya verification code";
  const htmlbody = `<div style="font-family:Arial,sans-serif;color:#16133f">
    <p>Your OTP is <b style="font-size:22px">${input.otp}</b>.</p>
    <p>This code is valid for 10 minutes.</p>
  </div>`;
  return sendEmail({ toEmail: input.toEmail, toName: input.toName, subject, htmlbody });
}

// One transactional email through ZeptoMail. Callers escape any user-supplied text in htmlbody.
export async function sendEmail(input: { toEmail: string; toName?: string; subject: string; htmlbody: string }) {
  const apiUrl = process.env.ZEPTOMAIL_API_URL || "https://api.zeptomail.in/v1.1/email";
  const apiKey = process.env.ZEPTOMAIL_API_KEY;
  const fromEmail = process.env.ZEPTOMAIL_FROM_EMAIL || "info@unnatividya.com";
  const fromName = process.env.ZEPTOMAIL_FROM_NAME || "Unnati Vidya";

  if (!apiKey) {
    return { ok: false, status: 0, body: { message: "ZeptoMail API key is not configured" } };
  }
  const { subject, htmlbody } = input;

  // A slow or unreachable provider is reported like any other failed send, never thrown, so a
  // form shows its own "couldn't send" message instead of an error page.
  let response: Response;
  try {
    response = await fetch(apiUrl, {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: apiKey,
    },
    body: JSON.stringify({
      from: {
        address: fromEmail,
        name: fromName,
      },
      to: [
        {
          email_address: {
            address: input.toEmail,
            name: input.toName || "Learner",
          },
        },
      ],
      subject,
      htmlbody,
    }),
  });
  } catch (error) {
    return { ok: false, status: 0, body: { message: error instanceof Error && error.name === "TimeoutError" ? "The email service timed out" : "The email service couldn't be reached" } };
  }

  let body: unknown = {};
  try {
    body = await response.json();
  } catch {
    // The body was not JSON (and can only be read once).
    body = { message: `Unreadable response (HTTP ${response.status})` };
  }

  return { ok: response.ok, status: response.status, body };
}
