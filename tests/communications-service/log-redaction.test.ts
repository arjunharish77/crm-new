import { describe, expect, it } from "vitest";
import { createLogger, isRedactedLogKey, redactLogText } from "../../apps/communications/src/log";

// Communications P1 Task P1-1.2: redacted structured logs.
function capture(level: "debug" | "info" = "info") {
  const lines: string[] = [];
  const log = createLogger({ level, base: { service: "communications", role: "sender" }, write: line => void lines.push(line), now: () => new Date("2026-12-13T10:00:00Z") });
  return { log, lines };
}

describe("communications log redaction", () => {
  it("drops link, html and authorization values", () => {
    const { log, lines } = capture();
    log.info("sending", { link: "https://x/reset-password?token=abc", html: "<p>", authorization: "Bearer x", workload: "auth" });
    const out = lines.join("\n");
    for (const secret of ["abc", "<p>", "Bearer"]) expect(out).not.toContain(secret);
    expect(JSON.parse(lines[0])).toMatchObject({ ts: "2026-12-13T10:00:00.000Z", level: "info", msg: "sending", service: "communications", role: "sender", workload: "auth" });
  });

  it("redacts content and credential keys at any depth, keeps refs and codes", () => {
    const { log, lines } = capture();
    log.warn("x", { nested: { resetLink: "l", subject: "s", recipient: "r", textBody: "t", apiKey: "k", password: "p", intentRef: "pi_1", errorCode: "SUPPRESSED" } });
    const nested = JSON.parse(lines[0]).nested;
    expect(nested).toEqual({ resetLink: "[redacted]", subject: "[redacted]", recipient: "[redacted]", textBody: "[redacted]", apiKey: "[redacted]", password: "[redacted]", intentRef: "pi_1", errorCode: "SUPPRESSED" });
    expect(isRedactedLogKey("workload")).toBe(false);
    expect(isRedactedLogKey("contextId")).toBe(false);
  });

  it("masks credential-shaped values, URLs with query/userinfo and e-mail addresses inside strings", () => {
    const text = redactLogText(
      "key AKIAABCDEFGHIJKLMNOP url https://h/p?token=zzz db postgresql://comm_service:pw@db/crm to someone@example.com v1:aaaa:bbbb:cccc",
    );
    for (const secret of ["AKIAABCDEFGHIJKLMNOP", "token=zzz", ":pw@", "someone@example.com", "v1:aaaa"]) expect(text).not.toContain(secret);
    expect(redactLogText("https://example.com/plain/path")).toBe("https://example.com/plain/path");
  });

  it("errors keep name and code; messages with an e-mail are withheld; stacks keep frames only", () => {
    const { log, lines } = capture();
    const error = Object.assign(new Error("Address user@example.com rejected"), { code: "MessageRejected" });
    log.error("send_failed", { err: error });
    const out = JSON.parse(lines[0]).err;
    expect(out).toMatchObject({ name: "Error", code: "MessageRejected", message: "[message withheld]" });
    expect(lines[0]).not.toContain("user@example.com");
    expect(out.stack.every((frame: string) => frame.startsWith("at "))).toBe(true);
    log.error("other", { err: new Error("plain failure") });
    expect(JSON.parse(lines[1]).err.message).toBe("plain failure");
  });

  it("respects the level and survives circular input", () => {
    const { log, lines } = capture("info");
    log.debug("hidden");
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    log.info("loop", { loop });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]).loop.self).toBe("[circular]");
  });
});
