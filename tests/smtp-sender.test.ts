import { beforeEach, describe, expect, it, vi } from "vitest";

const mail = vi.hoisted(() => {
  const sendMail = vi.fn();
  const close = vi.fn();
  const createTransport = vi.fn(() => ({ sendMail, close, use: vi.fn() }));
  return { sendMail, close, createTransport };
});
vi.mock("nodemailer", () => ({ default: { createTransport: mail.createTransport } }));

const guard = vi.hoisted(() => ({
  assertSafeSmtpDestination: vi.fn(async (host: string) => ({ address: "93.184.216.34", servername: host })),
}));
vi.mock("@/lib/server/outbound-request-guard", () => ({
  assertSafeSmtpDestination: guard.assertSafeSmtpDestination,
  UnsafeDestinationError: class UnsafeDestinationError extends Error {},
}));

const provider = (overrides: Record<string, unknown> = {}) => ({
  id: "smtp-1",
  updatedAt: "2026-12-01T00:00:00.000Z",
  config: { host: "smtp.example.com", port: 587, heloDomain: "mail.school.example" },
  secretConfig: { username: "user", password: "secret" },
  ...overrides,
});
const sender = { name: "Admissions", address: "admissions@school.example" };
const message = { id: "outbox-1", recipient: "parent@example.com", subject: "Fees", body: "Hello\n.\nSecond line" };

describe("smtp-sender", () => {
  beforeEach(async () => {
    // Drop pooled transports from the previous test first (this calls close()), then reset the mocks.
    const { resetSmtpTransportsForTests } = await import("@/lib/server/smtp-sender");
    resetSmtpTransportsForTests();
    mail.sendMail.mockReset().mockResolvedValue({ messageId: "<abc@school.example>" });
    mail.close.mockReset();
    mail.createTransport.mockClear();
    guard.assertSafeSmtpDestination.mockClear();
  });

  it("requires STARTTLS on 587, connects to the vetted address and verifies TLS against the host name", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    await expect(sendSmtpEmail(provider(), sender, message)).resolves.toEqual({ messageId: "<abc@school.example>" });
    expect(guard.assertSafeSmtpDestination).toHaveBeenCalledWith("smtp.example.com", 587);
    expect(mail.createTransport).toHaveBeenCalledWith(expect.objectContaining({
      host: "93.184.216.34", port: 587, secure: false, requireTLS: true, servername: "smtp.example.com",
      pool: true, auth: { user: "user", pass: "secret" }, name: "mail.school.example",
      disableFileAccess: true, disableUrlAccess: true,
    }));
    expect(mail.sendMail).toHaveBeenCalledWith(expect.objectContaining({
      from: { name: "Admissions", address: "admissions@school.example" },
      to: "parent@example.com",
      subject: "Fees",
      text: "Hello\n.\nSecond line",
    }));
  });

  it("uses implicit TLS on 465", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    await sendSmtpEmail(provider({ config: { host: "smtp.example.com", port: 465 } }), sender, message);
    expect(mail.createTransport).toHaveBeenCalledWith(expect.objectContaining({ port: 465, secure: true, requireTLS: false }));
  });

  it("reuses the pooled transport for the same connector version and replaces it when the connector changes", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    await sendSmtpEmail(provider(), sender, message);
    await sendSmtpEmail(provider(), sender, message);
    expect(mail.createTransport).toHaveBeenCalledTimes(1);
    await sendSmtpEmail(provider({ updatedAt: "2026-12-02T00:00:00.000Z" }), sender, message);
    expect(mail.createTransport).toHaveBeenCalledTimes(2);
    expect(mail.close).toHaveBeenCalledTimes(1);
  });

  it.each(["parent@example.com\r\nRCPT TO:<x@evil.example>", "not-an-email", "a@b", "a..b@example.com", ""])(
    "refuses recipient %j permanently without connecting",
    async (recipient) => {
      const { sendSmtpEmail, isPermanentSendError } = await import("@/lib/server/smtp-sender");
      const error = await sendSmtpEmail(provider(), sender, { ...message, recipient }).catch((e) => e);
      expect(isPermanentSendError(error)).toBe(true);
      expect(String(error.message)).toBe("INVALID_RECIPIENT");
      expect(mail.sendMail).not.toHaveBeenCalled();
    },
  );

  it("flattens CR/LF in the subject and the sender name so they can't add headers", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    await sendSmtpEmail(provider(), { name: "Adm\r\nBcc: x@evil.example", address: "admissions@school.example" }, { ...message, subject: "Hi\r\nBcc: x@evil.example" });
    const sent = mail.sendMail.mock.calls[0][0];
    expect(sent.subject).toBe("Hi Bcc: x@evil.example");
    expect(sent.from.name).toBe("Adm Bcc: x@evil.example");
  });

  it("passes extra headers through (used for List-Unsubscribe)", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    await sendSmtpEmail(provider(), sender, { ...message, headers: { "List-Unsubscribe": "<https://crm.example/api/public/unsubscribe/outbox-1>" } });
    expect(mail.sendMail.mock.calls[0][0].headers).toEqual({ "List-Unsubscribe": "<https://crm.example/api/public/unsubscribe/outbox-1>" });
  });

  it("maps a 550 rejection to a permanent failure and a 451 to a retry", async () => {
    const { sendSmtpEmail, isPermanentSendError } = await import("@/lib/server/smtp-sender");
    mail.sendMail.mockRejectedValueOnce(Object.assign(new Error("550 5.1.1 user unknown"), { code: "EENVELOPE", responseCode: 550 }));
    const rejected = await sendSmtpEmail(provider(), sender, message).catch((e) => e);
    expect(isPermanentSendError(rejected)).toBe(true);
    expect(rejected.message).toMatch(/^SMTP_REJECTED_550/);

    mail.sendMail.mockRejectedValueOnce(Object.assign(new Error("451 try later"), { code: "EENVELOPE", responseCode: 451 }));
    const deferred = await sendSmtpEmail(provider(), sender, message).catch((e) => e);
    expect(isPermanentSendError(deferred)).toBe(false);
    expect(deferred.message).toMatch(/^SMTP_TEMPORARY_451/);
  });

  it("drops the pooled connection after a connection/TLS/auth error so the next send reconnects", async () => {
    const { sendSmtpEmail } = await import("@/lib/server/smtp-sender");
    mail.sendMail.mockRejectedValueOnce(Object.assign(new Error("Connection closed"), { code: "ECONNECTION" }));
    await sendSmtpEmail(provider(), sender, message).catch(() => undefined);
    await sendSmtpEmail(provider(), sender, message);
    expect(mail.close).toHaveBeenCalledTimes(1);
    expect(mail.createTransport).toHaveBeenCalledTimes(2);
  });

  it("fails permanently when the connector points at a disallowed destination, without creating a transport", async () => {
    guard.assertSafeSmtpDestination.mockRejectedValueOnce(new Error("SMTP port must be one of 25, 465, 587, 2525"));
    const { sendSmtpEmail, isPermanentSendError } = await import("@/lib/server/smtp-sender");
    const error = await sendSmtpEmail(provider({ config: { host: "postgres", port: 5432 } }), sender, message).catch((e) => e);
    expect(isPermanentSendError(error)).toBe(true);
    expect(error.message).toContain("SMTP_DESTINATION_NOT_ALLOWED");
    expect(mail.createTransport).not.toHaveBeenCalled();
  });

  it("retries (not permanent) when the SMTP host can't be resolved right now", async () => {
    guard.assertSafeSmtpDestination.mockRejectedValueOnce(new Error("SMTP host could not be resolved"));
    const { sendSmtpEmail, isPermanentSendError } = await import("@/lib/server/smtp-sender");
    const error = await sendSmtpEmail(provider(), sender, message).catch((e) => e);
    expect(isPermanentSendError(error)).toBe(false);
  });
});
