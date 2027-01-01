import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

// SVC-01: the real mail library against a small mail server on this computer. Before the words of the email go out
// a failure can be tried again; after that only the server's own answer counts.
vi.mock("@/lib/server/outbound-request-guard", () => ({ assertSafeSmtpDestination: vi.fn(async (host: string) => ({ address: "127.0.0.1", servername: host })) }));
vi.mock("nodemailer", async (original) => {
  const real = (await original<{ default: { createTransport(options: object): unknown } }>()).default;
  // The stand-in server has no certificate.
  return { default: { createTransport: (options: object) => real.createTransport({ ...options, requireTLS: false, ignoreTLS: true, socketTimeout: 700, greetingTimeout: 700 }) } };
});
import { isPermanentSendError, resetSmtpTransportsForTests, sendSmtpEmail } from "@/lib/server/smtp-sender";
import { isUnclearSendError } from "@/lib/server/unclear-send";

type Step = "greeting" | "mail" | "rcpt" | "data" | "end";
const open: { server: Server; sockets: Set<Socket> }[] = [];
afterEach(() => { resetSmtpTransportsForTests(); for (const { server, sockets } of open.splice(0)) { for (const socket of sockets) socket.destroy(); server.close(); } });

/** `at`: what happens there instead of the usual answer: "cut", "silent" or a reply of its own. Counts the emails it took. */
async function mailServer(at: Partial<Record<Step, string>> = {}) {
  const seen = { taken: 0 }, sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket); socket.on("error", () => undefined);
    const say = (step: Step, usual: string) => { const own = at[step]; if (own === "cut") socket.destroy(); else if (own !== "silent") socket.write(`${own ?? usual}\r\n`); };
    let buffered = "", inData = false;
    say("greeting", "220 ready");
    socket.on("data", (chunk) => {
      buffered += chunk.toString();
      for (;;) {
        const end = buffered.indexOf(inData ? "\r\n.\r\n" : "\r\n");
        if (end < 0) return;
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + (inData ? 5 : 2));
        if (inData) { inData = false; seen.taken += 1; say("end", "250 queued"); continue; }
        if (/^EHLO/i.test(line)) socket.write("250 standin\r\n");
        else if (/^MAIL/i.test(line)) say("mail", "250 ok");
        else if (/^RCPT/i.test(line)) say("rcpt", "250 ok");
        else if (/^DATA/i.test(line)) { inData = !at.data; say("data", "354 go on"); }
        else if (/^QUIT/i.test(line)) socket.end("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  open.push({ server, sockets });
  const port = await new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  let sent = 0;
  const send = () => sendSmtpEmail({ id: `s${port}`, updatedAt: "2027-01-01T00:00:00Z", config: { host: "mail.example.com", port }, secretConfig: {} }, { name: "Admissions", address: "admissions@example.com" },
    { id: `m${++sent}`, recipient: "parent@example.com", subject: "Fees", body: "Hello" });
  return { seen, send };
}
const kind = async (work: Promise<unknown>) => work.then(() => "sent", (error) => (isUnclearSendError(error) ? "unclear" : isPermanentSendError(error) ? "refused" : "later"));

describe("an email through a mail server of the workspace's own", () => {
  it("is sent", async () => { const { seen, send } = await mailServer(); expect([await kind(send()), seen.taken]).toEqual(["sent", 1]); });
  it.each([
    ["greeting", "421 busy", "later"], ["greeting", "silent", "later"], ["mail", "cut", "later"], ["rcpt", "450 try later", "later"], ["rcpt", "550 nobody here", "refused"], ["data", "451 not now", "later"], ["data", "cut", "later"],
    ["end", "451 not now", "later"], ["end", "554 refused", "refused"], ["end", "cut", "unclear"], ["end", "silent", "unclear"],
  ] as [Step, string, string][])("at %s: %s is %s", async (step, what, expected) => {
    const { seen, send } = await mailServer({ [step]: what });
    expect(await kind(send())).toBe(expected);
    // The library must not have sent the email over and over by itself.
    expect(seen.taken).toBeLessThanOrEqual(1);
  }, 30_000);
  it("also on a connection used before", async () => {
    const at: Partial<Record<Step, string>> = {};
    const { seen, send } = await mailServer(at);
    expect(await kind(send())).toBe("sent");
    at.end = "cut";
    expect([await kind(send()), seen.taken]).toEqual(["unclear", 2]);
  }, 30_000);
});
