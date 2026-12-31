import { createCipheriv, createECDH, createHash, hkdfSync, randomBytes, sign, type KeyObject } from "node:crypto";

// Web Push without a package: the message only the browser can read (RFC 8291 with the aes128gcm coding of RFC 8188), and
// the signed note that says who sends it (VAPID, RFC 8292). No database, no network.

export type DeviceKeys = { /** The browser's public key, 65 bytes. */ p256dh: string; /** Its shared secret, 16 bytes. */ auth: string };
/** More doesn't fit into the one record a push service takes. */
export const MOST_BYTES = 3900;
const RECORD = 4096, CURVE = "prime256v1", LINE = /^[A-Za-z0-9_-]+={0,2}$/;

/** Whether a browser's keys can be used: right length, and a real point on the curve. */
export function areDeviceKeys(keys: { p256dh?: unknown; auth?: unknown } | null | undefined): keys is DeviceKeys {
  if (typeof keys?.p256dh !== "string" || typeof keys.auth !== "string" || !LINE.test(keys.p256dh) || !LINE.test(keys.auth)) return false;
  const point = Buffer.from(keys.p256dh, "base64url");
  if (point.length !== 65 || point[0] !== 4 || Buffer.from(keys.auth, "base64url").length !== 16) return false;
  const own = createECDH(CURVE);
  own.generateKeys();
  try { own.computeSecret(point); return true; } catch { return false; }
}

/** `fixed`: only for the worked example of the RFC. Every real message has its own key and salt. */
export function sealMessage(text: string, device: DeviceKeys, fixed?: { privateKey: Buffer; salt: Buffer }): Buffer {
  const message = Buffer.from(text, "utf8");
  if (message.length > MOST_BYTES) throw new Error("PUSH_TOO_LONG");
  const own = createECDH(CURVE), theirs = Buffer.from(device.p256dh, "base64url");
  if (fixed) own.setPrivateKey(fixed.privateKey); else own.generateKeys();
  const salt = fixed?.salt ?? randomBytes(16), ours = own.getPublicKey();
  const mixed = Buffer.from(hkdfSync("sha256", own.computeSecret(theirs), Buffer.from(device.auth, "base64url"), Buffer.concat([Buffer.from("WebPush: info\0"), theirs, ours]), 32));
  const key = Buffer.from(hkdfSync("sha256", mixed, salt, "Content-Encoding: aes128gcm\0", 16)), nonce = Buffer.from(hkdfSync("sha256", mixed, salt, "Content-Encoding: nonce\0", 12));
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  // 2: the last record.
  const body = Buffer.concat([cipher.update(message), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
  const head = Buffer.alloc(21);
  salt.copy(head); head.writeUInt32BE(RECORD, 16); head[20] = ours.length;
  return Buffer.concat([head, ours, body]);
}

const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** The note for one push service, valid until `until` (at most 24 hours ahead). `sender`: an https address to reach the sender at. */
export function vapidToken(service: URL, sender: string, key: KeyObject, until: number): string {
  const text = `${part({ typ: "JWT", alg: "ES256" })}.${part({ aud: service.origin, exp: Math.floor(until / 1000), sub: sender })}`;
  return `${text}.${sign("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

/** At most 32 letters: a newer message with the same topic takes the place of one that still waits at the push service. */
export const topicOf = (tag: string) => createHash("sha256").update(tag).digest("base64url").slice(0, 32);
