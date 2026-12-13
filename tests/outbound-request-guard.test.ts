import { beforeEach, describe, expect, it, vi } from "vitest";

// F07 fix (WP06): tenant-configurable outbound destinations (webhook subscriptions, marketplace
// app webhooks, AI provider endpoints, HTTP communication connectors) previously had no
// validation beyond "non-empty URL" -- confirmed by the audit as exploitable SSRF, most severely
// via the webhook test-delivery console, which echoes the raw response body back to the caller.
const dnsMocks = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ default: { lookup: dnsMocks.lookup } }));

beforeEach(() => {
  dnsMocks.lookup.mockReset();
});

describe("assertSafeOutboundUrl", () => {
  it("rejects a non-http(s) scheme", async () => {
    const { assertSafeOutboundUrl, UnsafeDestinationError } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl("file:///etc/passwd")).rejects.toThrow(UnsafeDestinationError);
    await expect(assertSafeOutboundUrl("ftp://example.com/x")).rejects.toThrow(UnsafeDestinationError);
  });

  it("rejects an unparsable URL", async () => {
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl("not a url")).rejects.toThrow("not a valid URL");
  });

  it("rejects the literal hostname localhost without needing DNS", async () => {
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl("http://localhost:8080/webhook")).rejects.toThrow();
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it("rejects the cloud-metadata literal IP directly, without a DNS lookup", async () => {
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl("http://169.254.169.254/latest/meta-data/")).rejects.toThrow();
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it.each([
    ["127.0.0.1", "loopback"],
    ["10.1.2.3", "RFC1918 10/8"],
    ["172.16.5.5", "RFC1918 172.16/12"],
    ["192.168.1.1", "RFC1918 192.168/16"],
    ["169.254.169.254", "link-local / cloud metadata"],
    ["0.0.0.0", "this-network"],
  ])("rejects the literal private/loopback IP %s (%s)", async (ip) => {
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl(`http://${ip}/x`)).rejects.toThrow();
  });

  it("rejects a hostname that currently resolves to a private IP (not just a literal IP in the URL)", async () => {
    dnsMocks.lookup.mockResolvedValue([{ address: "10.0.0.5", family: 4 }]);
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl("https://internal-service.example.invalid/webhook")).rejects.toThrow(
      "This destination is not allowed",
    );
    expect(dnsMocks.lookup).toHaveBeenCalledWith("internal-service.example.invalid", { all: true, verbatim: true });
  });

  it("rejects when even ONE of several resolved addresses is private (multi-A-record DNS rebinding shape)", async () => {
    dnsMocks.lookup.mockResolvedValue([
      { address: "203.0.113.9", family: 4 }, // looks public...
      { address: "127.0.0.1", family: 4 }, // ...but this one doesn't
    ]);
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl("https://mixed.example.invalid/webhook")).rejects.toThrow();
  });

  it("rejects an IPv6 loopback/link-local/unique-local destination", async () => {
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl("http://[::1]/x")).rejects.toThrow();
    await expect(assertSafeOutboundUrl("http://[fe80::1]/x")).rejects.toThrow();
    await expect(assertSafeOutboundUrl("http://[fd00::1]/x")).rejects.toThrow();
  });

  it("rejects an IPv4-mapped IPv6 address pointing at a private range", async () => {
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl("http://[::ffff:127.0.0.1]/x")).rejects.toThrow();
  });

  it("rejects when the hostname cannot be resolved at all", async () => {
    dnsMocks.lookup.mockRejectedValue(new Error("ENOTFOUND"));
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl("https://nonexistent.example.invalid/webhook")).rejects.toThrow(
      "This destination is not allowed",
    );
  });

  it("allows a normal public destination", async () => {
    dnsMocks.lookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeOutboundUrl("https://api.partner.example/webhook")).resolves.toBeUndefined();
  });
});

describe("resolveSafeOutboundDestination", () => {
  it("returns the host name and every checked address", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }]);
    const { resolveSafeOutboundDestination } = await import("@/lib/server/outbound-request-guard");
    const destination = await resolveSafeOutboundDestination("https://API.Partner.example/hook");
    expect(destination.hostname).toBe("api.partner.example");
    expect(destination.url.href).toBe("https://api.partner.example/hook");
    expect(destination.addresses).toEqual([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1::1", family: 6 }]);
  });

  it("returns a literal public IP as its own address, without DNS", async () => {
    const { resolveSafeOutboundDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(resolveSafeOutboundDestination("http://8.8.8.8/x")).resolves.toMatchObject({ hostname: "8.8.8.8", addresses: [{ address: "8.8.8.8", family: 4 }] });
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it("refuses when any answer is private, like assertSafeOutboundUrl", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }]);
    const { resolveSafeOutboundDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(resolveSafeOutboundDestination("https://mixed.example/")).rejects.toThrow("This destination is not allowed");
  });

  it.each([
    ["http://127.0.0.1/", "loopback"],
    ["http://10.0.0.1/", "RFC1918"],
    ["http://172.31.255.255/", "RFC1918 172.16/12 top"],
    ["http://192.168.0.1/", "RFC1918"],
    ["http://169.254.169.254/latest/meta-data/", "cloud metadata"],
    ["http://169.254.0.1/", "link-local"],
    ["http://100.64.0.1/", "CGNAT low"],
    ["http://100.127.255.254/", "CGNAT high"],
    ["http://0.0.0.0/", "unspecified"],
    ["http://[::1]/", "IPv6 loopback"],
    ["http://[fe80::1]/", "IPv6 link-local"],
    ["http://[fd12:3456::1]/", "IPv6 ULA fd"],
    ["http://[fc00::1]/", "IPv6 ULA fc"],
    ["http://[::ffff:127.0.0.1]/", "IPv4-mapped loopback"],
    ["http://[::ffff:169.254.169.254]/", "IPv4-mapped metadata"],
    ["http://[::ffff:10.0.0.1]/", "IPv4-mapped RFC1918"],
    ["http://[::127.0.0.1]/", "IPv4-compatible"],
    ["http://[::ffff:0:7f00:1]/", "SIIT"],
    ["http://[64:ff9b::7f00:1]/", "NAT64 loopback"],
    ["http://[64:ff9b::a9fe:a9fe]/", "NAT64 metadata"],
    ["http://[2002:7f00:1::]/", "6to4"],
    ["http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/", "Teredo"],
    ["http://[2001:db8::1]/", "documentation"],
    ["http://[ff02::1]/", "multicast"],
    ["http://[fec0::1]/", "site-local"],
  ])("refuses the literal %s (%s) without DNS", async (rawUrl) => {
    const { resolveSafeOutboundDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(resolveSafeOutboundDestination(rawUrl)).rejects.toThrow("This destination is not allowed");
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it("allows a literal public IPv6 address and returns it without brackets", async () => {
    const { resolveSafeOutboundDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(resolveSafeOutboundDestination("http://[2606:2800:220:1::1]/x")).resolves.toMatchObject({
      hostname: "2606:2800:220:1::1",
      addresses: [{ address: "2606:2800:220:1::1", family: 6 }],
    });
  });

  it.each([
    ["10.0.0.5"],
    ["127.0.0.1"],
    ["169.254.169.254"],
    ["100.64.0.9"],
    ["::1"],
    ["fe80::1"],
    ["fd00::1"],
    ["::ffff:127.0.0.1"],
    ["::ffff:7f00:1"],
    ["::ffff:a9fe:a9fe"],
    ["::127.0.0.1"],
    ["::ffff:0:7f00:1"],
    ["64:ff9b::7f00:1"],
    ["64:ff9b::a9fe:a9fe"],
    ["2002:7f00:1::"],
    ["2001:0:4136:e378:8000:63bf:3fff:fdd2"],
    ["2001:db8::1"],
    ["ff02::1"],
    ["fec0::1"],
  ])("refuses a host name whose DNS answer is %s", async (address) => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address, family: address.includes(":") ? 6 : 4 }]);
    const { resolveSafeOutboundDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(resolveSafeOutboundDestination("https://sneaky.example/")).rejects.toThrow("This destination is not allowed");
  });
});

describe("assertSafeSmtpDestination", () => {
  it("allows a public SMTP host on a standard port and returns the vetted address to connect to", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("smtp.example.com", 587)).resolves.toEqual({ address: "93.184.216.34", servername: "smtp.example.com" });
  });

  it.each([22, 80, 443, 5432, 6379, 0, Number.NaN])("rejects non-SMTP port %s without a DNS lookup", async (port) => {
    const { assertSafeSmtpDestination, UnsafeDestinationError } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("smtp.example.com", port)).rejects.toThrow(UnsafeDestinationError);
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it.each(["localhost", "127.0.0.1", "10.0.0.5", "169.254.169.254", "::1"])("rejects internal host %s", async (host) => {
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination(host, 587)).rejects.toThrow();
  });

  it("rejects a hostname that resolves to a private address (e.g. the docker 'postgres' service)", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "172.18.0.3", family: 4 }]);
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("postgres", 587)).rejects.toThrow("disallowed address");
  });

  it("rejects a host containing whitespace, CR/LF or a URL", async () => {
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("smtp.example.com\r\nRCPT", 587)).rejects.toThrow("not a valid host name");
    await expect(assertSafeSmtpDestination("https://smtp.example.com", 587)).rejects.toThrow("not a valid host name");
  });

  it("says when the host can't be resolved (a temporary problem the sender retries)", async () => {
    dnsMocks.lookup.mockRejectedValueOnce(new Error("ENOTFOUND"));
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("nope.example.com", 587)).rejects.toThrow("could not be resolved");
  });
});

describe("assertSafeSmtpDestination: more address forms", () => {
  it.each(["fe80::1", "fc00::1", "::ffff:127.0.0.1", "[::1]"])("rejects the literal address %s", async (host) => {
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination(host, 587)).rejects.toThrow();
    expect(dnsMocks.lookup).not.toHaveBeenCalled();
  });

  it("rejects a host when any one of its addresses is internal", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }]);
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("mail.example.com", 25)).rejects.toThrow("disallowed address");
  });

  it("rejects a host that resolves to an internal IPv6 address", async () => {
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "fd00::5", family: 6 }]);
    const { assertSafeSmtpDestination } = await import("@/lib/server/outbound-request-guard");
    await expect(assertSafeSmtpDestination("mail.example.com", 465)).rejects.toThrow("disallowed address");
  });
});


// The voice-bot knowledge form says "not found" for a site with no DNS answer, "unsafe" otherwise;
// the public message stays the same for every refusal.
describe("UnsafeDestinationError reason", () => {
  beforeEach(() => dnsMocks.lookup.mockReset());

  it("marks a host with no DNS answer UNRESOLVED and a private answer REFUSED, with one message", async () => {
    const { assertSafeOutboundUrl } = await import("@/lib/server/outbound-request-guard");
    dnsMocks.lookup.mockRejectedValueOnce(new Error("ENOTFOUND"));
    await expect(assertSafeOutboundUrl("https://no-such-site.invalid/")).rejects.toMatchObject({ reason: "UNRESOLVED", message: "This destination is not allowed" });
    dnsMocks.lookup.mockResolvedValueOnce([]);
    await expect(assertSafeOutboundUrl("https://empty.example/")).rejects.toMatchObject({ reason: "UNRESOLVED" });
    dnsMocks.lookup.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    await expect(assertSafeOutboundUrl("https://internal.example/")).rejects.toMatchObject({ reason: "REFUSED", message: "This destination is not allowed" });
    await expect(assertSafeOutboundUrl("http://127.0.0.1/admin")).rejects.toMatchObject({ reason: "REFUSED" });
  });
});
