import { beforeEach, describe, expect, it, vi } from "vitest";

const counts = vi.hoisted(() => new Map<string, number>());
vi.mock("@/lib/server/rate-limit", () => ({
  peekRateLimit: async ({ key, limit }: { key: string; limit: number }) => ({ allowed: (counts.get(key) ?? 0) < limit, resetSeconds: 60 }),
  checkRateLimit: async ({ key, limit }: { key: string; limit: number }) => { counts.set(key, (counts.get(key) ?? 0) + 1); return { allowed: counts.get(key)! <= limit, resetSeconds: 60 }; },
}));
import { assertMayBook, countNewBooking, plainEmail } from "../src/lib/server/booking/limits";
import { connectionOf } from "../src/lib/server/client-ip";
import { forgetTimes, keptStarts } from "../src/lib/server/booking/times-kept";

const page = { id: "page" };
beforeEach(() => counts.clear());

describe("who counts as one", () => {
  it("is a /64 of IPv6, however it is written, and each address of IPv4", () => {
    const home = connectionOf("2001:db8:1:2::1");
    expect(home).toBe("2001:db8:1:2::/64");
    for (const same of ["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:0DB8:0001:0002::9", "2001:db8:1:2:0:0:0:1%en0"]) expect(connectionOf(same), same).toBe(home);
    expect(connectionOf("2001:db8:1:3::1")).not.toBe(home); expect(connectionOf("2001:db8::1")).toBe("2001:db8:0:0::/64"); expect(connectionOf("::1")).toBe("0:0:0:0::/64");
    expect(connectionOf("192.0.2.1")).toBe("192.0.2.1"); expect(connectionOf("::ffff:192.0.2.1")).toBe("192.0.2.1"); expect(connectionOf("unknown")).toBe("unknown");
  });
  it("is one inbox, whatever comes after the plus", () => {
    expect([plainEmail("a+1@x.invalid"), plainEmail("A+1+2@x.invalid"), plainEmail("a@x.invalid"), plainEmail("a@x+y.invalid")]).toEqual(["a@x.invalid", "a@x.invalid", "a@x.invalid", "a@x+y.invalid"]);
    expect(plainEmail("+919800000101")).toBe("+919800000101");
  });
});
describe("new bookings by strangers", () => {
  const book = async (ip: string, at = page) => { await assertMayBook(at, ip); await countNewBooking(at, ip); };
  it("are five a day from one connection, on all pages together; looking counts nothing", async () => {
    for (let turn = 0; turn < 20; turn += 1) await assertMayBook(page, "192.0.2.1");
    for (let turn = 0; turn < 5; turn += 1) await book("192.0.2.1");
    await expect(book("192.0.2.1", { id: "another" })).rejects.toMatchObject({ status: 429, code: "TOO_MANY" });
    await book("192.0.2.2");
  });
  it("are thirty an hour and two hundred a day on one page", async () => {
    for (let turn = 0; turn < 30; turn += 1) await book(`192.0.2.${turn}`);
    await expect(book("192.0.2.99")).rejects.toMatchObject({ status: 429, code: "TOO_MANY" });
    await book("192.0.2.99", { id: "another" });
    counts.clear(); counts.set("booking-new:page-86400:page", 200);
    await expect(book("192.0.2.99")).rejects.toMatchObject({ status: 429 });
  });
  it("don't all count as one when the address isn't known", async () => { for (let turn = 0; turn < 8; turn += 1) await book("unknown"); });
});
describe("times that are kept", () => {
  const at = (id: string, tenantId = "one", version = 1) => ({ id, tenantId, version });
  it("are read once in twenty seconds, for each page, version and kind", async () => {
    const read = vi.fn(async () => [1]);
    await Promise.all([keptStarts(at("a"), "PHONE", read, 0), keptStarts(at("a"), "PHONE", read, 10)]); await keptStarts(at("a"), "PHONE", read, 19_999); expect(read).toHaveBeenCalledTimes(1);
    await keptStarts(at("a"), "PHONE", read, 20_000); await keptStarts(at("a"), "MEETING", read, 20_000); await keptStarts(at("a", "one", 2), "PHONE", read, 20_000); expect(read).toHaveBeenCalledTimes(4);
  });
  it("are forgotten for one workspace, and never kept when they failed", async () => {
    const read = vi.fn(async () => [1]), now = 100_000;
    await keptStarts(at("b"), "PHONE", read, now); await keptStarts(at("c", "two"), "PHONE", read, now); forgetTimes("one");
    await keptStarts(at("b"), "PHONE", read, now); await keptStarts(at("c", "two"), "PHONE", read, now); expect(read).toHaveBeenCalledTimes(3);
    await expect(keptStarts(at("d"), "PHONE", async () => { throw new Error("no"); }, now)).rejects.toThrow("no");
    expect(await keptStarts(at("d"), "PHONE", read, now)).toEqual([1]);
  });
  it("are at most two hundred lists", async () => {
    const read = vi.fn(async () => [1]);
    await keptStarts(at("first"), "PHONE", read, 200_000);
    for (let turn = 0; turn < 200; turn += 1) await keptStarts(at(`p${turn}`), "PHONE", read, 200_000);
    await keptStarts(at("p199"), "PHONE", read, 200_000); expect(read).toHaveBeenCalledTimes(201);
    await keptStarts(at("first"), "PHONE", read, 200_000); expect(read).toHaveBeenCalledTimes(202);
  });
});
