import { describe, expect, it } from "vitest";
import {
  checkCommClaimFence,
  COMM_SIGNATURE_MAX_SKEW_SECONDS,
  signCommRequest,
  verifyCommRequest,
} from "@/lib/server/comm-service-signature";

// Group 2 signing (design §5). Not mounted on any route yet.
const current = { id: "k2", secret: "c".repeat(48) };
const previous = { id: "k1", secret: "p".repeat(48) };
const request = { method: "POST", path: "/api/internal/communications/claim", body: '{"workload":"auth","batch":5}' };
const now = 1_765_500_000;

function nonceStore() {
  const seen = new Set<string>();
  return async (keyId: string, nonce: string) => {
    const key = `${keyId}:${nonce}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
}
const verify = (header: string | null, overrides: Partial<typeof request> = {}, at = now, store = nonceStore(), keys: any = { current, previous }) =>
  verifyCommRequest(header, { ...request, ...overrides }, keys, store, at);

describe("comm service request signing", () => {
  it("accepts a fresh request signed with the current or the previous key", async () => {
    expect(await verify(signCommRequest(current, request, { timestamp: now }))).toMatchObject({ ok: true, keyId: "k2" });
    expect(await verify(signCommRequest(previous, request, { timestamp: now }))).toMatchObject({ ok: true, keyId: "k1" });
  });

  it("refuses a replayed nonce, but only after the signature checks out", async () => {
    const store = nonceStore();
    const header = signCommRequest(current, request, { timestamp: now, nonce: "nonce-aaaaaaaaaaaaaaaa" });
    expect(await verify(header, {}, now, store)).toMatchObject({ ok: true });
    expect(await verify(header, {}, now, store)).toEqual({ ok: false, reason: "REPLAYED" });
    let called = false;
    const forged = header.replace(/v1=[0-9a-f]{64}/, `v1=${"0".repeat(64)}`);
    expect(await verifyCommRequest(forged, request, { current }, async () => { called = true; return true; }, now)).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
    expect(called).toBe(false);
  });

  it.each([
    ["body", { body: '{"workload":"campaign","batch":5000}' }],
    ["path", { path: "/api/internal/communications/credential" }],
    ["method", { method: "PUT" }],
  ])("binds the %s", async (_label, change) => {
    expect(await verify(signCommRequest(current, request, { timestamp: now }), change)).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it("refuses stale or future timestamps outside the skew window", async () => {
    const header = signCommRequest(current, request, { timestamp: now });
    expect(await verify(header, {}, now + COMM_SIGNATURE_MAX_SKEW_SECONDS)).toMatchObject({ ok: true });
    expect(await verify(header, {}, now + COMM_SIGNATURE_MAX_SKEW_SECONDS + 1)).toEqual({ ok: false, reason: "STALE" });
    expect(await verify(signCommRequest(current, request, { timestamp: now + 120 }))).toEqual({ ok: false, reason: "STALE" });
  });

  it("refuses an unknown or retired key and a key that signs with the wrong secret", async () => {
    expect(await verify(signCommRequest({ id: "k0", secret: "o".repeat(48) }, request, { timestamp: now }))).toEqual({ ok: false, reason: "UNKNOWN_KEY" });
    expect(await verify(signCommRequest(previous, request, { timestamp: now }), {}, now, nonceStore(), { current })).toEqual({ ok: false, reason: "UNKNOWN_KEY" });
    expect(await verify(signCommRequest({ id: "k2", secret: "x".repeat(48) }, request, { timestamp: now }))).toEqual({ ok: false, reason: "BAD_SIGNATURE" });
  });

  it.each([
    [null, "MISSING"],
    ["", "MISSING"],
    ["k=k2,t=1,n=short,v1=00", "MALFORMED"],
    [`k=k2,t=${now},n=nonce-aaaaaaaaaaaaaaaa,v1=${"a".repeat(64)},extra=1`, "MALFORMED"],
    [`k=k2,k=k1,t=${now},n=nonce-aaaaaaaaaaaaaaaa`, "MALFORMED"],
    [`k=k2,t=${now},n=nonce-aaaaaaaaaaaaaaaa,v1=${"A".repeat(64)}`, "MALFORMED"],
    ["x".repeat(400), "MALFORMED"],
  ])("refuses a malformed header %#", async (header, reason) => {
    expect(await verify(header as string | null)).toEqual({ ok: false, reason });
  });

  it("is not configured without a usable key, and will not sign with a short secret", async () => {
    expect(await verify(signCommRequest(current, request, { timestamp: now }), {}, now, nonceStore(), { current: { id: "k2", secret: "short" } })).toEqual({ ok: false, reason: "NOT_CONFIGURED" });
    expect(() => signCommRequest({ id: "k2", secret: "short" }, request)).toThrow("COMM_SIGNING_KEY_INVALID");
  });
});

describe("comm claim fence", () => {
  const at = new Date("2026-12-12T10:00:00Z");
  const row = { claimId: "claim-1", generation: 3, leaseExpiresAt: "2026-12-12T10:05:00Z" };
  it("passes the current claim inside its lease", () => {
    expect(checkCommClaimFence(row, { claimId: "claim-1", generation: 3 }, at)).toBeNull();
  });
  it.each([
    ["another claim", row, { claimId: "claim-2", generation: 3 }, "CLAIM_NOT_FOUND"],
    ["no row", null, { claimId: "claim-1", generation: 3 }, "CLAIM_NOT_FOUND"],
    ["a released claim", { ...row, claimId: null }, { claimId: "claim-1", generation: 3 }, "CLAIM_NOT_FOUND"],
    ["an older generation", row, { claimId: "claim-1", generation: 2 }, "CLAIM_SUPERSEDED"],
    ["an expired lease", { ...row, leaseExpiresAt: "2026-12-12T09:59:59Z" }, { claimId: "claim-1", generation: 3 }, "CLAIM_EXPIRED"],
  ])("refuses %s", (_label, current, presented, reason) => {
    expect(checkCommClaimFence(current as any, presented, at)).toBe(reason);
  });
});
