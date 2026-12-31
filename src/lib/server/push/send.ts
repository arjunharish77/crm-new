import { execute, query, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { logEvent } from "@/lib/server/logger";
import { publicAppOrigin } from "@/lib/server/public-app-url";
import { openSubscription, type Subscription } from "@/lib/server/push/sealed";
import { pushKey } from "@/lib/server/push/key";
import { pushAddress } from "@/lib/server/push/services";
import { sealMessage, topicOf, vapidToken } from "@/lib/server/push/web-push";
import { checkRateLimit, peekRateLimit } from "@/lib/server/rate-limit";
import { safeOutboundFetch, type SafeOutboundResponse } from "@/lib/server/safe-fetch";

export type PushKind = "FIRST_CALL" | "BOOKING" | "OTHER";
export type PushMessage = { kind: PushKind; title: string; body?: string; /** A path in the CRM, "/dashboard/…". */ link: string; /** A newer one with the same tag takes the older one's place. */ tag?: string; ttlSeconds?: number; urgent?: boolean };

export type PushHttp = (url: string, init: { method: string; headers: Record<string, string>; body: Uint8Array<ArrayBuffer> }, options: { timeoutMs: number; maxResponseBytes: number }) => Promise<Pick<SafeOutboundResponse, "status" | "ok">>;
let http: PushHttp = safeOutboundFetch;
export function setPushHttpForTests(next: PushHttp | null) {
  if (process.env.NODE_ENV === "production") throw new Error("NOT_AVAILABLE");
  http = next ?? safeOutboundFetch;
}

type Row = { id: string; tenantId: string; subscription: unknown };
type Outcome = "SENT" | "GONE" | "FAILED" | "TOO_MANY";
const MOST_AN_HOUR = 60, MOST_FAILURES = 20;
/** The other notifications leave room for new leads and bookings. */
const MOST_OTHER_AN_HOUR = 45;
// Without a time of its own: a new lead is old news after two minutes, a booking after a quarter of an hour.
const LASTS: Record<PushKind, number> = { FIRST_CALL: 120, BOOKING: 900, OTHER: 12 * 3600 };

// Only people who may still sign in, in a workspace that is open.
const devicesOf = (tenantId: string, userId: string, which: string, value: unknown) => query<Row>(
  `select d.id, d."tenantId", d.subscription from "PushDevice" d
     join "User" u on u.id = d."userId" and u."tenantId" = d."tenantId" and u.status = 'ACTIVE' and u."deletedAt" is null
     join "Tenant" t on t.id = d."tenantId" and t.status = 'ACTIVE'
    where d."tenantId" = $1 and d."userId" = $2 and ${which}`, [tenantId, userId, value]);

/** An alert to every device where this person switched this kind on. Never throws; answers how many devices took it. */
export async function sendPush(tenantId: string, userId: string, message: PushMessage): Promise<number> {
  try {
    if (!tenantId) return 0;
    return await runInWorkspace(tenantId, async () => {
      const devices = await devicesOf(tenantId, userId, "$3 = any(d.kinds)", message.kind);
      return (await Promise.all(devices.map((row) => deliver(row, message)))).filter((outcome) => outcome === "SENT").length;
    });
  } catch (error) {
    logEvent("error", "push_failed", { kind: message?.kind, reason: error instanceof Error ? error.name : "unknown" });
    return 0;
  }
}

/** The test alert to one device of the person's own, whatever it is switched on for. Null: there is no such device. */
export async function sendTestPush(tenantId: string, userId: string, deviceId: string): Promise<Outcome | null> {
  return runInWorkspace(tenantId, async () => {
    const [row] = await devicesOf(tenantId, userId, "d.id = $3", deviceId);
    return row ? deliver(row, { kind: "OTHER", title: "Alerts work on this device", body: "This is how the CRM reaches you here.", link: "/dashboard/account/notifications", tag: "test", ttlSeconds: 60, urgent: true }, true) : null;
  });
}

async function deliver(row: Row, message: PushMessage, isTest = false): Promise<Outcome> {
  try {
    const key = `push-device:${row.id}`, windowSeconds = 3600;
    if (message.kind === "OTHER" && !isTest && !(await peekRateLimit({ key, limit: MOST_OTHER_AN_HOUR, windowSeconds })).allowed) return "TOO_MANY";
    if (!(await checkRateLimit({ key, limit: MOST_AN_HOUR, windowSeconds })).allowed) return "TOO_MANY";
    const subscription = openSubscription(row), address = pushAddress(subscription.endpoint);
    const status = address ? await post(address, subscription, message) : 410;
    if (status === 404 || status === 410) {
      await execute(`delete from "PushDevice" where "tenantId" = $1 and id = $2`, [row.tenantId, row.id]);
      return "GONE";
    }
    if (status >= 200 && status < 300) {
      await execute(`update "PushDevice" set "lastSentAt" = now(), failures = 0 where "tenantId" = $1 and id = $2`, [row.tenantId, row.id]);
      return "SENT";
    }
    // The name of the service and its answer; never the address, which is the device's own.
    logEvent("warn", "push_not_taken", { kind: message.kind, service: address!.hostname, status });
    const failed = await queryOne<{ failures: number }>(`update "PushDevice" set failures = failures + 1 where "tenantId" = $1 and id = $2 returning failures`, [row.tenantId, row.id]);
    if (failed && failed.failures >= MOST_FAILURES) await execute(`delete from "PushDevice" where "tenantId" = $1 and id = $2 and failures >= $3`, [row.tenantId, row.id, MOST_FAILURES]);
    return "FAILED";
  } catch (error) {
    logEvent("error", "push_failed", { kind: message.kind, reason: error instanceof Error ? error.name : "unknown" });
    return "FAILED";
  }
}

/** The push service's answer, or 0 when there was none. */
async function post(address: URL, subscription: Subscription, message: PushMessage): Promise<number> {
  const { publicKey, privateKey } = await pushKey();
  const cut = (text: string | undefined, most: number) => (text && text.length > most ? `${text.slice(0, most - 1)}…` : text);
  const link = /^\/dashboard(?:[/?#]|$)/.test(message.link) ? message.link.slice(0, 1000) : "/dashboard";
  const sealed = sealMessage(JSON.stringify({ kind: message.kind, title: cut(message.title, 120), body: cut(message.body, 300), link, tag: message.tag?.slice(0, 200) }), subscription.keys);
  const urgent = message.urgent ?? message.kind !== "OTHER";
  const headers: Record<string, string> = {
    Authorization: `vapid t=${note(address, publicKey, privateKey)}, k=${publicKey}`, "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
    TTL: String(Math.max(0, Math.round(message.ttlSeconds ?? LASTS[message.kind]))), Urgency: urgent ? "high" : "normal", ...(message.tag ? { Topic: topicOf(message.tag) } : {}),
  };
  // Redirects are never followed there: one is an answer like any other refusal.
  return http(address.href, { method: "POST", headers, body: new Uint8Array(sealed) }, { timeoutMs: 5_000, maxResponseBytes: 2_048 }).then((answer) => answer.status, () => 0);
}

// The same note for a few hours: the services don't like a new one with each alert.
const notes = new Map<string, { token: string; until: number }>(), HOUR = 3_600_000;
function note(address: URL, publicKey: string, privateKey: Parameters<typeof vapidToken>[2]): string {
  const at = `${address.origin} ${publicKey}`, known = notes.get(at);
  if (known && known.until > Date.now()) return known.token;
  // Services take https addresses only; on a laptop the CRM's own is http.
  const token = vapidToken(address, publicAppOrigin().replace(/^http:/, "https:"), privateKey, Date.now() + 12 * HOUR);
  if (notes.size >= 200) notes.clear();
  notes.set(at, { token, until: Date.now() + 6 * HOUR });
  return token;
}
