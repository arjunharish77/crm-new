import { describe, expect, it } from "vitest";
import { normalizeFromName, parseSenderAddress, addressOnDomain } from "@/lib/communication-senders/address";
import {
  domainBlockReason,
  resolveSenderForSend,
  usableSenders,
  type SenderActor,
  type SenderDomainRow,
  type SenderRow,
  type SenderSnapshot,
} from "@/lib/communication-senders/resolve";
import { hashReplyToToken, issueReplyToToken, verifyReplyToToken } from "@/lib/server/comm-reply-to-token";
import { explicitSecretKeyring } from "@/lib/server/secret-keyring";

// Communications P2 WP-G (P2_PLAN §7.2; spec §11, §14; owner decision Q7): the pure sender rules.
// T11 (spoofing), T05 (unverified/drifted domain blocks), T21 email part (no rule means block).

const verified = (over: Partial<SenderDomainRow> = {}): SenderDomainRow => ({
  id: "dom-acme", domain: "acme.com", state: "VERIFIED", verifiedForSending: true, dkimStatus: "SUCCESS", mailFromStatus: "SUCCESS",
  associationPresent: true, driftCodes: [], sesTenantState: "ACTIVE", sesTenantSendingStatus: "ENABLED", ...over,
});
const shared = (over: Partial<SenderRow> = {}): SenderRow => ({
  id: "s-support", kind: "SHARED", status: "ACTIVE", name: "Acme Support", address: "support@acme.com", domainId: "dom-acme", ownerUserId: null,
  categories: ["TRANSACTIONAL", "BUSINESS_COMMUNICATION"], replyToAddress: null, ...over,
});
const personal = (over: Partial<SenderRow> = {}): SenderRow => ({
  id: "s-alice", kind: "PERSONAL", status: "ACTIVE", name: "Alice", address: "alice@acme.com", domainId: "dom-acme", ownerUserId: "u-alice",
  categories: ["TRANSACTIONAL", "BUSINESS_COMMUNICATION"], replyToAddress: null, ...over,
});
const snapshot = (over: Partial<SenderSnapshot> = {}): SenderSnapshot => ({
  settings: { personalSendersEnabled: true, personalSenderCategories: ["TRANSACTIONAL", "BUSINESS_COMMUNICATION"] },
  senders: [shared(), personal()],
  permissions: [{ senderId: "s-support", principalType: "ROLE", principalId: "role-sales" }],
  domains: [verified()],
  defaults: [{ category: "BUSINESS_COMMUNICATION", senderId: "s-support" }],
  confirmedReplyTo: [],
  userLoginAddresses: [],
  ...over,
});
const user = (over: Partial<Extract<SenderActor, { kind: "USER" }>> = {}): SenderActor => ({
  kind: "USER", userId: "u-bob", email: "bob@acme.com", roleId: "role-sales", teamIds: [], isTenantAdmin: false, ...over,
});
const alice = user({ userId: "u-alice", email: "alice@acme.com", roleId: "role-other" });
const resolve = (over: Partial<Parameters<typeof resolveSenderForSend>[0]> = {}) =>
  resolveSenderForSend({ channel: "EMAIL", category: "BUSINESS_COMMUNICATION", actor: user(), snapshot: snapshot(), ...over });

describe("addresses and From names", () => {
  it("accepts dot-atom local parts on an A-label domain and lowercases only the domain", () => {
    expect(parseSenderAddress("Sales.Team+in@ACME.com")).toEqual({ ok: true, value: { address: "Sales.Team+in@acme.com", local: "Sales.Team+in", domain: "acme.com" } });
    expect(addressOnDomain("hello", "acme.co.in")).toMatchObject({ ok: true, value: { address: "hello@acme.co.in" } });
  });

  it("refuses header injection, quotes, double @, display-name tricks and IP domains", () => {
    for (const bad of ["a@b@acme.com", "x@acme.com\r\nBcc: v@evil.com", "\"q\"@acme.com", "a b@acme.com", "a..b@acme.com", ".a@acme.com", "a@1.2.3.4", "a@acme", "<a@acme.com>", "a@acme.com,b@acme.com", ""]) {
      expect(parseSenderAddress(bad).ok, bad).toBe(false);
    }
    expect(addressOnDomain("x@evil.com", "acme.com").ok).toBe(false);
  });

  it("From names: no CR/LF, no @ or angle brackets, no bidi overrides, 1-100 characters", () => {
    expect(normalizeFromName("  Acme Support ")).toBe("Acme Support");
    for (const bad of ["Acme\r\nBcc: x", "ceo@bank.com", "Acme <support@acme.com>", "\"Acme\"", "back\\slash", "‮evil", "", " ", "x".repeat(101)]) {
      expect(normalizeFromName(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("domain verification is re-checked at call time", () => {
  it("only a fully verified, non-drifted domain on an active, sending-enabled SES tenant is sendable", () => {
    expect(domainBlockReason(verified())).toBeNull();
    expect(domainBlockReason(undefined)).toBe("DOMAIN_MISSING");
    expect(domainBlockReason(verified({ state: "DRIFTED", driftCodes: ["DKIM_NOT_SUCCESS"] }))).toBe("DOMAIN_DRIFTED");
    expect(domainBlockReason(verified({ driftCodes: ["ASSOCIATION_MISSING"] }))).toBe("DOMAIN_DRIFTED");
    for (const state of ["AWAITING_DNS", "REQUESTED", "REMOVAL_REQUESTED", "VERIFICATION_TIMED_OUT", "FAILED", "REVIEW_REQUIRED"]) {
      expect(domainBlockReason(verified({ state })), state).toBe("DOMAIN_NOT_VERIFIED");
    }
    expect(domainBlockReason(verified({ verifiedForSending: false }))).toBe("DOMAIN_NOT_VERIFIED");
    expect(domainBlockReason(verified({ dkimStatus: "PENDING" }))).toBe("DKIM_NOT_READY");
    expect(domainBlockReason(verified({ mailFromStatus: "FAILED" }))).toBe("MAIL_FROM_NOT_READY");
    expect(domainBlockReason(verified({ associationPresent: null }))).toBe("ASSOCIATION_MISSING");
    expect(domainBlockReason(verified({ sesTenantState: "REVIEW_REQUIRED" }))).toBe("SES_TENANT_NOT_READY");
    expect(domainBlockReason(verified({ sesTenantSendingStatus: "DISABLED" }))).toBe("SES_TENANT_PAUSED");
    expect(domainBlockReason(verified({ sesTenantSendingStatus: null }))).toBe("SES_TENANT_PAUSED");
  });

  it("a sender on a drifted, unverified or removed domain is refused with DOMAIN_UNVERIFIED", () => {
    expect(resolve({ requestedSenderId: "s-support", snapshot: snapshot({ domains: [verified({ state: "DRIFTED", driftCodes: ["MAIL_FROM_NOT_SUCCESS"] })] }) }))
      .toMatchObject({ ok: false, code: "DOMAIN_UNVERIFIED", reason: "DOMAIN_DRIFTED" });
    expect(resolve({ requestedSenderId: "s-support", snapshot: snapshot({ domains: [verified({ state: "AWAITING_DNS", verifiedForSending: false })] }) }))
      .toMatchObject({ ok: false, code: "DOMAIN_UNVERIFIED", reason: "DOMAIN_NOT_VERIFIED" });
    expect(resolve({ requestedSenderId: "s-support", snapshot: snapshot({ domains: [] }) })).toMatchObject({ ok: false, code: "DOMAIN_UNVERIFIED", reason: "DOMAIN_MISSING" });
    // An address no longer on its bound domain (defence in depth; the database refuses it too).
    expect(resolve({ requestedSenderId: "s-support", snapshot: snapshot({ senders: [shared({ address: "support@evil.com" })] }) }))
      .toMatchObject({ ok: false, code: "DOMAIN_UNVERIFIED", reason: "DOMAIN_MISMATCH" });
  });
});

describe("explicit choice, permissions and categories", () => {
  it("an authorized explicit sender wins, with From, Reply-To and the route", () => {
    expect(resolve({ requestedSenderId: "s-support" })).toEqual({
      ok: true,
      sender: { senderId: "s-support", kind: "SHARED", fromName: "Acme Support", fromAddress: "support@acme.com", replyTo: null, domainId: "dom-acme", domain: "acme.com", route: "EXPLICIT" },
    });
  });

  it("role, team and user permissions; admins always; partners never; no permission = refused", () => {
    const only = (principalType: "ROLE" | "TEAM" | "USER", principalId: string) => snapshot({ permissions: [{ senderId: "s-support", principalType, principalId }] });
    expect(resolve({ requestedSenderId: "s-support", snapshot: only("TEAM", "team-1"), actor: user({ roleId: null, teamIds: ["team-1"] }) }).ok).toBe(true);
    expect(resolve({ requestedSenderId: "s-support", snapshot: only("USER", "u-bob"), actor: user({ roleId: null }) }).ok).toBe(true);
    expect(resolve({ requestedSenderId: "s-support", snapshot: only("ROLE", "role-x"), actor: user() })).toMatchObject({ ok: false, code: "SENDER_NOT_PERMITTED" });
    expect(resolve({ requestedSenderId: "s-support", snapshot: snapshot({ permissions: [] }), actor: user({ isTenantAdmin: true }) }).ok).toBe(true);
    expect(resolve({ requestedSenderId: "s-support", actor: user({ isPartner: true }) })).toMatchObject({ ok: false, code: "SENDER_NOT_PERMITTED" });
  });

  it("automations use only senders that allow them, and never a personal sender", () => {
    const withWorkflow = snapshot({ permissions: [{ senderId: "s-support", principalType: "AUTOMATION", principalId: "WORKFLOW" }] });
    expect(resolve({ requestedSenderId: "s-support", snapshot: withWorkflow, actor: { kind: "AUTOMATION", source: "WORKFLOW" } }).ok).toBe(true);
    expect(resolve({ requestedSenderId: "s-support", snapshot: withWorkflow, actor: { kind: "AUTOMATION", source: "API" } })).toMatchObject({ ok: false, code: "SENDER_NOT_PERMITTED" });
    expect(resolve({ requestedSenderId: "s-alice", actor: { kind: "AUTOMATION", source: "WORKFLOW" } })).toMatchObject({ ok: false, code: "SENDER_NOT_OWNER" });
  });

  it("impersonation refused: nobody sends as another user's personal sender, not even an admin or a support session", () => {
    expect(resolve({ requestedSenderId: "s-alice", actor: user() })).toMatchObject({ ok: false, code: "SENDER_NOT_OWNER" });
    expect(resolve({ requestedSenderId: "s-alice", actor: user({ isTenantAdmin: true }) })).toMatchObject({ ok: false, code: "SENDER_NOT_OWNER" });
    expect(resolve({ requestedSenderId: "s-alice", actor: { ...alice, isImpersonating: true } as SenderActor })).toMatchObject({ ok: false, code: "SENDER_NOT_OWNER", reason: "IMPERSONATION" });
    expect(resolve({ requestedSenderId: "s-alice", actor: alice })).toMatchObject({ ok: true, sender: { kind: "PERSONAL", fromAddress: "alice@acme.com" } });
  });

  it("a personal sender stops when the switch is off, the owner's login email changed, or the category isn't allowed for personal senders", () => {
    expect(resolve({ requestedSenderId: "s-alice", actor: alice, snapshot: snapshot({ settings: { personalSendersEnabled: false, personalSenderCategories: ["BUSINESS_COMMUNICATION"] } }) }))
      .toMatchObject({ ok: false, code: "PERSONAL_SENDERS_DISABLED" });
    expect(resolve({ requestedSenderId: "s-alice", actor: { ...alice, email: "alice@other.com" } as SenderActor })).toMatchObject({ ok: false, code: "PERSONAL_SENDER_ADDRESS_CHANGED" });
    expect(resolve({ requestedSenderId: "s-alice", actor: alice, category: "TRANSACTIONAL", snapshot: snapshot({ settings: { personalSendersEnabled: true, personalSenderCategories: ["BUSINESS_COMMUNICATION"] } }) }))
      .toMatchObject({ ok: false, code: "SENDER_CATEGORY_NOT_ALLOWED", reason: "PERSONAL_CATEGORY" });
  });

  it("category, status and a shared address that became someone's login email", () => {
    expect(resolve({ requestedSenderId: "s-support", category: "MARKETING" })).toMatchObject({ ok: false, code: "SENDER_CATEGORY_NOT_ALLOWED" });
    expect(resolve({ requestedSenderId: "s-support", snapshot: snapshot({ senders: [shared({ status: "DISABLED" })] }) })).toMatchObject({ ok: false, code: "SENDER_INACTIVE" });
    expect(resolve({ requestedSenderId: "s-support", snapshot: snapshot({ userLoginAddresses: ["support@acme.com"] }) })).toMatchObject({ ok: false, code: "SENDER_ADDRESS_BELONGS_TO_USER" });
    expect(resolve({ requestedSenderId: "nope" })).toEqual({ ok: false, code: "SENDER_NOT_FOUND" });
    expect(resolve({ channel: "WHATSAPP" })).toEqual({ ok: false, code: "UNSUPPORTED_CHANNEL" });
    expect(resolve({ category: "AUTHENTICATION" })).toEqual({ ok: false, code: "CATEGORY_INVALID" });
  });
});

describe("Reply-To", () => {
  it("on a sendable verified domain, or a confirmed outside mailbox; otherwise refused", () => {
    const onDomain = snapshot({ senders: [shared({ replyToAddress: "sales@acme.com" })] });
    expect(resolve({ requestedSenderId: "s-support", snapshot: onDomain })).toMatchObject({ ok: true, sender: { replyTo: "sales@acme.com" } });
    const outside = snapshot({ senders: [shared({ replyToAddress: "team@gmail.com" })] });
    expect(resolve({ requestedSenderId: "s-support", snapshot: outside })).toMatchObject({ ok: false, code: "REPLY_TO_UNVERIFIED" });
    expect(resolve({ requestedSenderId: "s-support", snapshot: { ...outside, confirmedReplyTo: ["Team@Gmail.com"] } }).ok).toBe(true);
    // Reply-To on a second domain that drifted is no longer usable.
    const second = snapshot({ senders: [shared({ replyToAddress: "x@beta.com" })], domains: [verified(), verified({ id: "dom-beta", domain: "beta.com", state: "DRIFTED", driftCodes: ["DKIM_NOT_SUCCESS"] })] });
    expect(resolve({ requestedSenderId: "s-support", snapshot: second })).toMatchObject({ ok: false, code: "REPLY_TO_UNVERIFIED" });
  });
});

describe("defaults and the no-rule block (spec §14)", () => {
  it("no explicit choice: the permitted default; none = SENDER_REQUIRED", () => {
    expect(resolve()).toMatchObject({ ok: true, sender: { senderId: "s-support", route: "DEFAULT" } });
    expect(resolve({ category: "TRANSACTIONAL" })).toEqual({ ok: false, code: "SENDER_REQUIRED", reason: "NO_DEFAULT" });
    expect(resolve({ actor: user({ roleId: "role-x" }) })).toMatchObject({ ok: false, code: "SENDER_REQUIRED", reason: "DEFAULT_NOT_PERMITTED" });
    // A default that drifted is reported as the actionable domain problem.
    expect(resolve({ snapshot: snapshot({ domains: [verified({ state: "DRIFTED", driftCodes: ["X"] })] }) })).toMatchObject({ ok: false, code: "DOMAIN_UNVERIFIED" });
    // A personal sender can never act as a default.
    expect(resolve({ actor: alice, snapshot: snapshot({ defaults: [{ category: "BUSINESS_COMMUNICATION", senderId: "s-alice" }] }) })).toMatchObject({ ok: false, code: "SENDER_REQUIRED" });
  });

  it("a refused explicit choice never falls back to the default", () => {
    expect(resolve({ requestedSenderId: "s-alice" })).toMatchObject({ ok: false, code: "SENDER_NOT_OWNER" });
    expect(resolve({ requestedSenderId: "missing" })).toMatchObject({ ok: false, code: "SENDER_NOT_FOUND" });
  });

  it("usableSenders lists only what this actor may use now", () => {
    expect(usableSenders(snapshot(), user()).map(row => row.senderId)).toEqual(["s-support"]);
    expect(usableSenders(snapshot(), alice).map(row => row.senderId)).toEqual(["s-alice"]);
    expect(usableSenders(snapshot({ domains: [] }), user({ isTenantAdmin: true }))).toEqual([]);
    expect(usableSenders(snapshot(), user(), "MARKETING")).toEqual([]);
  });
});

describe("Reply-To confirmation token", () => {
  const keyring = explicitSecretKeyring({ current: "k1", keys: { k1: Buffer.alloc(32, 7), k0: Buffer.alloc(32, 3) } });
  const now = new Date("2026-12-13T10:00:00Z");
  const issue = (expiresAt = new Date(now.getTime() + 3600_000)) => issueReplyToToken({ tenantId: "tenant-a", rowId: "11111111-2222-3333-4444-555555555555", expiresAt, keyring });

  it("round-trips the workspace and row, and the hash matches", () => {
    const { token, tokenHash } = issue();
    expect(tokenHash).toBe(hashReplyToToken(token));
    expect(tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyReplyToToken(token, { now, keyring })).toMatchObject({ ok: true, tenantId: "tenant-a", rowId: "11111111-2222-3333-4444-555555555555", tokenHash });
    expect(issue().token).not.toBe(token);
  });

  it("refuses tampering, other keys, wrong shape and expiry", () => {
    const { token } = issue();
    const parts = token.split(".");
    const swapTenant = [...parts];
    swapTenant[2] = Buffer.from("tenant-b").toString("base64url");
    expect(verifyReplyToToken(swapTenant.join("."), { now, keyring })).toEqual({ ok: false, code: "REPLY_TO_LINK_INVALID" });
    const longer = [...parts];
    longer[4] = String(Number(parts[4]) + 999999);
    expect(verifyReplyToToken(longer.join("."), { now, keyring })).toEqual({ ok: false, code: "REPLY_TO_LINK_INVALID" });
    expect(verifyReplyToToken(token, { now, keyring: explicitSecretKeyring({ current: "k1", keys: { k1: Buffer.alloc(32, 9) } }) })).toEqual({ ok: false, code: "REPLY_TO_LINK_INVALID" });
    expect(verifyReplyToToken(token.replace(/^rt1/, "rt2"), { now, keyring })).toEqual({ ok: false, code: "REPLY_TO_LINK_INVALID" });
    for (const bad of [null, "", "x", 42, `${token}.extra`]) expect(verifyReplyToToken(bad, { now, keyring }).ok).toBe(false);
    expect(verifyReplyToToken(token, { now: new Date(now.getTime() + 2 * 3600_000), keyring })).toEqual({ ok: false, code: "REPLY_TO_LINK_EXPIRED" });
  });
});
