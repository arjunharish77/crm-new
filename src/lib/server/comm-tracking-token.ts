import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "crypto";
import { getSecretKeyring, KEY_ID_PATTERN, type SecretKeyring } from "@/lib/server/secret-keyring";
import { isRegisteredDerivedKeyPurpose, type DerivedKeyPurpose } from "@/lib/server/secret-locations";
import type { ClickTrackingHook } from "@/lib/communication-html/click-tracking";

// Communications P3 WP-3L (P3_PLAN §6.12; LEDGER P3-01 Q7): the opaque tokens in the CRM's own click
// redirect (GET /t/c/<token>) and open pixel (GET /t/o/<token>).
//
//   c1.<keyId>.<base64url(iv(12) || AES-256-GCM ciphertext || tag(16))>    click
//   o1.<keyId>.<base64url(...)>                                             open
//
// Payload, ENCRYPTED (not just signed), so no tenant id, message id, link or address is readable in the
// URL: click {v, t: tenant, m: message, k: link key, u: destination, i: issued}; open {v, t, m, i}. GCM
// authenticates it; the AAD binds the token kind and key id, so a click token can't be replayed as an
// open token and any change to key id, iv, ciphertext or tag fails. The AES key is derived per keyring
// key with its own purpose label (HMAC-SHA256(kek, "crm-derived-key.v1.comm_tracking_token")), never the
// key that seals stored secrets, nor the preference-token key. Rotation as comm-preference-token.ts:
// tokens name their key id and keep working while that key stays in the keyring file.
//
// A token is a capability to be redirected to ONE catalogued destination and to record ONE event for
// ONE message. It never authorizes anything else. The redirect still checks the destination against the
// append-only link catalogue (comm-tracking.ts), so even a leaked key can't make an open redirect.
//
// Kill switch: COMM_CLICK_TRACKING = off (default) | clicks | on (clicks and the open pixel). While off,
// buildClickTrackingHook returns null, so the send path leaves links exactly as WP-3C's plan marked
// them. Tokens already in sent mail keep working whatever the setting (old mail must not break).

export const TRACKING_TOKEN_PURPOSE: DerivedKeyPurpose = "comm_tracking_token";
if (!isRegisteredDerivedKeyPurpose(TRACKING_TOKEN_PURPOSE)) throw new Error("SECRET_PURPOSE_UNREGISTERED");
const DERIVE_LABEL = `crm-derived-key.v1.${TRACKING_TOKEN_PURPOSE}`;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const LINK_KEY = /^link-[0-9]{1,4}$/;
export const MAX_TOKEN_DESTINATION = 2000;
export const CLICK_TOKEN_PATTERN = /^c1\.[a-z0-9]{2,16}\.[A-Za-z0-9_-]{40,3200}$/;
export const OPEN_TOKEN_PATTERN = /^o1\.[a-z0-9]{2,16}\.[A-Za-z0-9_-]{40,400}$/;

export type ClickTokenPayload = { tenantId: string; messageId: string; linkKey: string; destination: string; issuedAt: number };
export type OpenTokenPayload = { tenantId: string; messageId: string; issuedAt: number };
export type DecodedToken<T> = { status: "valid"; payload: T; keyId: string } | { status: "invalid"; reason: "FORMAT" | "KEY_UNKNOWN" | "AUTH" | "PAYLOAD" };

export type TrackingMode = "off" | "clicks" | "on";
export function trackingMode(): TrackingMode {
  const value = String(process.env.COMM_CLICK_TRACKING ?? "").trim().toLowerCase();
  return value === "on" ? "on" : value === "clicks" ? "clicks" : "off";
}

function derivedKey(kek: Buffer) {
  return createHmac("sha256", kek).update(DERIVE_LABEL).digest();
}
function aad(kind: "c1" | "o1", keyId: string) {
  return Buffer.from(`crm-comm-tracking-token.v1.${kind}.${keyId}`, "utf8");
}

function seal(kind: "c1" | "o1", body: string, keyring: SecretKeyring): string {
  const keyId = keyring.current;
  const kek = keyring.keys.get(keyId);
  if (!kek || !KEY_ID_PATTERN.test(keyId)) throw new Error("TRACKING_TOKEN_KEY_MISSING");
  const key = derivedKey(kek);
  try {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(kind, keyId));
    const encrypted = Buffer.concat([cipher.update(body, "utf8"), cipher.final()]);
    return `${kind}.${keyId}.${Buffer.concat([iv, encrypted, cipher.getAuthTag()]).toString("base64url")}`;
  } finally {
    key.fill(0);
  }
}

function open(kind: "c1" | "o1", token: string, keyring: SecretKeyring): { text: string; keyId: string } | { reason: "FORMAT" | "KEY_UNKNOWN" | "AUTH" } {
  const [, keyId, blob] = token.split(".");
  const kek = keyring.keys.get(keyId);
  if (!kek) return { reason: "KEY_UNKNOWN" };
  const bytes = Buffer.from(blob, "base64url");
  if (bytes.toString("base64url") !== blob || bytes.length < 12 + 16 + 2) return { reason: "FORMAT" };
  const key = derivedKey(kek);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(aad(kind, keyId));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    return { text: Buffer.concat([decipher.update(bytes.subarray(12, bytes.length - 16)), decipher.final()]).toString("utf8"), keyId };
  } catch {
    return { reason: "AUTH" };
  } finally {
    key.fill(0);
  }
}

function webDestination(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_TOKEN_DESTINATION || !/^https?:\/\//i.test(value)) return null;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || !url.hostname) return null;
    return value;
  } catch {
    return null;
  }
}

export function mintClickToken(input: { tenantId: string; messageId: string; linkKey: string; destination: string; now?: Date }, keyring: SecretKeyring = getSecretKeyring()): string {
  if (!ID_PATTERN.test(input.tenantId) || !ID_PATTERN.test(input.messageId) || !LINK_KEY.test(input.linkKey)) throw new Error("TRACKING_TOKEN_INPUT_INVALID");
  const destination = webDestination(input.destination);
  if (!destination) throw new Error("TRACKING_TOKEN_INPUT_INVALID");
  const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
  return seal("c1", JSON.stringify({ v: 1, t: input.tenantId, m: input.messageId, k: input.linkKey, u: destination, i: issuedAt }), keyring);
}

export function mintOpenToken(input: { tenantId: string; messageId: string; now?: Date }, keyring: SecretKeyring = getSecretKeyring()): string {
  if (!ID_PATTERN.test(input.tenantId) || !ID_PATTERN.test(input.messageId)) throw new Error("TRACKING_TOKEN_INPUT_INVALID");
  const issuedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
  return seal("o1", JSON.stringify({ v: 1, t: input.tenantId, m: input.messageId, i: issuedAt }), keyring);
}

function parse(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Opens a click token. Never throws for bad input; the reason is for tests and metrics only, never shown. */
export function decodeClickToken(token: unknown, options: { keyring?: SecretKeyring; now?: Date } = {}): DecodedToken<ClickTokenPayload> {
  if (typeof token !== "string" || !CLICK_TOKEN_PATTERN.test(token)) return { status: "invalid", reason: "FORMAT" };
  const opened = open("c1", token, options.keyring ?? getSecretKeyring());
  if ("reason" in opened) return { status: "invalid", reason: opened.reason };
  const v = parse(opened.text);
  if (!v || v.v !== 1 || typeof v.t !== "string" || !ID_PATTERN.test(v.t) || typeof v.m !== "string" || !ID_PATTERN.test(v.m)
    || typeof v.k !== "string" || !LINK_KEY.test(v.k) || !Number.isInteger(v.i)) return { status: "invalid", reason: "PAYLOAD" };
  const destination = webDestination(v.u);
  if (!destination) return { status: "invalid", reason: "PAYLOAD" };
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if ((v.i as number) > now + 300) return { status: "invalid", reason: "PAYLOAD" };
  return { status: "valid", keyId: opened.keyId, payload: { tenantId: v.t, messageId: v.m, linkKey: v.k, destination, issuedAt: v.i as number } };
}

export function decodeOpenToken(token: unknown, options: { keyring?: SecretKeyring; now?: Date } = {}): DecodedToken<OpenTokenPayload> {
  if (typeof token !== "string" || !OPEN_TOKEN_PATTERN.test(token)) return { status: "invalid", reason: "FORMAT" };
  const opened = open("o1", token, options.keyring ?? getSecretKeyring());
  if ("reason" in opened) return { status: "invalid", reason: opened.reason };
  const v = parse(opened.text);
  if (!v || v.v !== 1 || typeof v.t !== "string" || !ID_PATTERN.test(v.t) || typeof v.m !== "string" || !ID_PATTERN.test(v.m) || !Number.isInteger(v.i)) return { status: "invalid", reason: "PAYLOAD" };
  const now = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if ((v.i as number) > now + 300) return { status: "invalid", reason: "PAYLOAD" };
  return { status: "valid", keyId: opened.keyId, payload: { tenantId: v.t, messageId: v.m, issuedAt: v.i as number } };
}

/**
 * The hook for WP-3C's prepareEmailForDelivery (`clickTracking` option), bound to one tenant and one
 * message. Null while COMM_CLICK_TRACKING is off. The caller passes it only for MARKETING mail; the
 * pipeline itself also rewrites only links its MARKETING plan marked TRACKED.
 */
export function buildClickTrackingHook(input: { tenantId: string; messageId: string; baseUrl: string; mode?: TrackingMode; keyring?: SecretKeyring; now?: Date }): ClickTrackingHook | null {
  const mode = input.mode ?? trackingMode();
  if (mode === "off") return null;
  const base = String(input.baseUrl ?? "").replace(/\/+$/, "");
  if (!/^https?:\/\/[^/?#]+$/i.test(base)) throw new Error("TRACKING_BASE_URL_INVALID");
  const keyring = input.keyring ?? getSecretKeyring();
  return {
    clickUrl(link, destination) {
      if (destination.length > MAX_TOKEN_DESTINATION) return null;
      return `${base}/t/c/${mintClickToken({ tenantId: input.tenantId, messageId: input.messageId, linkKey: link.id, destination, now: input.now }, keyring)}`;
    },
    openPixelUrl() {
      return mode === "on" ? `${base}/t/o/${mintOpenToken({ tenantId: input.tenantId, messageId: input.messageId, now: input.now }, keyring)}` : null;
    },
  };
}
