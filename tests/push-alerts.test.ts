import { createDecipheriv, createECDH, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ALERT_KIND_LABELS, ALERT_KINDS, FIRST_ALERT_KINDS } from "@/lib/alerts/kinds";
import { alertsAfterSignIn, leaveAlerts, rememberDevice, thisDevice, whatStopsAlerts } from "@/components/alerts/this-device";
import { pushAddress } from "@/lib/server/push/services";
import { areDeviceKeys, MOST_BYTES, sealMessage, topicOf, vapidToken } from "@/lib/server/push/web-push";

/** A browser that reads what was sent to it, written from RFC 8291 and 8188 and not from the code above. */
function browser() {
  const own = createECDH("prime256v1"), auth = randomBytes(16);
  const p256dh = own.generateKeys();
  return {
    keys: { p256dh: p256dh.toString("base64url"), auth: auth.toString("base64url") },
    read(sent: Buffer) {
      const salt = sent.subarray(0, 16), size = sent.readUInt32BE(16), sender = sent.subarray(21, 21 + sent[20]), body = sent.subarray(21 + sent[20]);
      const first = hkdfSync("sha256", own.computeSecret(sender), auth, Buffer.concat([Buffer.from("WebPush: info\0"), p256dh, sender]), 32);
      const key = Buffer.from(hkdfSync("sha256", Buffer.from(first), salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16)), nonce = Buffer.from(hkdfSync("sha256", Buffer.from(first), salt, Buffer.from("Content-Encoding: nonce\0"), 12));
      const open = createDecipheriv("aes-128-gcm", key, nonce);
      open.setAuthTag(body.subarray(-16));
      const plain = Buffer.concat([open.update(body.subarray(0, -16)), open.final()]);
      expect(plain.at(-1)).toBe(2);
      expect(body.length).toBeLessThanOrEqual(size);
      return plain.subarray(0, -1).toString("utf8");
    },
  };
}

describe("the message (RFC 8291, RFC 8188)", () => {
  it("gives the worked example of RFC 8291, section 5", () => {
    // Published numbers of the RFC, in the pieces its lines have.
    const sender = Buffer.from(["yfWPiYE-n46HLnH0", "KqZOF1fJJU3MYrct", "3AELtAQ-oRw"].join(""), "base64url"), salt = Buffer.from(["DGv6ra1nlYg", "DCS1FRnbzlw"].join(""), "base64url");
    const device = { p256dh: ["BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-", "JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"].join(""), auth: ["BTBZMqHH6r4", "Tts7J_aSIgg"].join("") };
    const sent = sealMessage("When I grow up, I want to be a watermelon", device, { privateKey: sender, salt });
    expect(sent.toString("base64url")).toBe([
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml",
      "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT",
      "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    ].join(""));
  });
  it("is read by the browser it is for, and by no other", () => {
    const mine = browser(), other = browser(), text = JSON.stringify({ title: "New lead to call – नमस्ते" }), sent = sealMessage(text, mine.keys);
    expect(mine.read(sent)).toBe(text);
    expect(() => other.read(sent)).toThrow();
    expect(sealMessage(text, mine.keys).equals(sent)).toBe(false);
    expect(mine.read(sealMessage("x".repeat(MOST_BYTES), mine.keys)).length).toBe(MOST_BYTES);
    expect(sealMessage("x".repeat(MOST_BYTES), mine.keys).length).toBeLessThanOrEqual(4096);
    expect(() => sealMessage("x".repeat(MOST_BYTES + 1), mine.keys)).toThrow("PUSH_TOO_LONG");
  });
  it("takes only keys a browser can have", () => {
    const { keys } = browser();
    expect(areDeviceKeys(keys)).toBe(true);
    const offCurve = Buffer.alloc(65, 7); offCurve[0] = 4;
    for (const wrong of [null, {}, { ...keys, auth: randomBytes(12).toString("base64url") }, { ...keys, p256dh: randomBytes(64).toString("base64url") }, { ...keys, p256dh: offCurve.toString("base64url") }, { ...keys, p256dh: `${keys.p256dh} ` }]) expect(areDeviceKeys(wrong)).toBe(false);
  });
});

describe("who sends it (VAPID, RFC 8292)", () => {
  it("is a signed ES256 token for that one service", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" }), until = Date.now() + 3_600_000;
    const [head, body, signature] = vapidToken(new URL("https://fcm.googleapis.com/fcm/send/abc"), "https://crm.example.test", privateKey, until).split(".");
    const read = (text: string) => JSON.parse(Buffer.from(text, "base64url").toString());
    expect(read(head)).toEqual({ typ: "JWT", alg: "ES256" });
    expect(read(body)).toEqual({ aud: "https://fcm.googleapis.com", exp: Math.floor(until / 1000), sub: "https://crm.example.test" });
    expect(Buffer.from(signature, "base64url").length).toBe(64);
    expect(verify("sha256", Buffer.from(`${head}.${body}`), { key: createPublicKey(publicKey.export({ type: "spki", format: "pem" })), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))).toBe(true);
  });
  it("makes a topic of any tag that a push service takes", () => {
    expect(topicOf("first-call:1/ü")).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(topicOf("a")).not.toBe(topicOf("b"));
  });
});

describe("where it may go", () => {
  it("only to the push services of the browsers, over https", () => {
    for (const good of ["https://fcm.googleapis.com/fcm/send/a:b", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://eu.push.services.mozilla.com/x", "https://wns2-pn1p.notify.windows.com/w/?token=x", "https://web.push.apple.com/x"]) expect(pushAddress(good)?.href).toBe(good);
    for (const wrong of ["http://fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "https://fcm.googleapis.com.example.test/x", "https://xfcm.googleapis.com/x", "https://notify.windows.com.evil.test/", "https://evilpush.apple.com/", "https://a@web.push.apple.com/x", "https://127.0.0.1/x", "file:///etc/passwd", "", null, 7, `https://fcm.googleapis.com/${"x".repeat(2000)}`]) expect(pushAddress(wrong)).toBeNull();
  });
});

describe("the kinds", () => {
  it("each has a name, and the other notifications are off at the start", () => {
    expect(Object.keys(ALERT_KIND_LABELS)).toEqual([...ALERT_KINDS]);
    expect(FIRST_ALERT_KINDS).toEqual(["FIRST_CALL", "BOOKING"]);
  });
});

describe("the service worker (public/push-sw.js)", () => {
  const code = readFileSync("public/push-sw.js", "utf8"), origin = "https://crm.example.test";
  type Page = { url: string; focused: boolean; visibilityState: string; focus: () => Promise<void> };
  function worker(pages: Partial<Page>[] = []) {
    const handlers: Record<string, (event: any) => void> = {}, shown: any[] = [], opened: string[] = [], asked: any[] = [], closed: string[] = [];
    const windows = pages.map((page) => ({ url: `${origin}/dashboard`, focused: false, visibilityState: "hidden", focus: vi.fn(async () => undefined), ...page }));
    const self = {
      location: { origin }, addEventListener: (name: string, run: (event: any) => void) => { handlers[name] = run; },
      registration: {
        showNotification: async (title: string, options: any) => { shown.push({ title, ...options }); },
        getNotifications: async ({ tag }: { tag: string }) => shown.filter((item) => item.tag === tag).map((item) => ({ close: () => closed.push(item.tag) })),
        pushManager: { subscribe: async (options: any) => ({ endpoint: "https://fcm.googleapis.com/new", options, toJSON: () => ({ keys: { p256dh: "p", auth: "a" } }) }) },
      },
      clients: { matchAll: async () => windows, openWindow: async (url: string) => { opened.push(url); } },
    };
    vm.runInNewContext(code, { self, URL, JSON, String, Promise, setTimeout: (run: () => void) => run(), fetch: async (url: string, init: any) => { asked.push({ url, ...init }); return { ok: true }; } });
    const send = async (name: string, event: Record<string, unknown>) => { let work: Promise<unknown> = Promise.resolve(); handlers[name]({ ...event, waitUntil: (next: Promise<unknown>) => { work = next; } }); await work; };
    return { handlers, shown, opened, asked, closed, windows, send, push: (message: unknown) => send("push", { data: { json: () => message } }), click: (link: unknown) => send("notificationclick", { notification: { close: vi.fn(), data: { link } } }) };
  }

  it("listens to three things only: no requests, no cache", () => {
    expect(Object.keys(worker().handlers).sort()).toEqual(["notificationclick", "push", "pushsubscriptionchange"]);
    expect(code).not.toMatch(/caches|importScripts/);
  });
  it("shows an alert, also one it can't read", async () => {
    const { push, send, shown } = worker();
    await push({ kind: "OTHER", title: "Task reminder", link: "/dashboard/notifications", tag: "t1" });
    await send("push", { data: { json: () => { throw new Error(); } } });
    await send("push", { data: null });
    expect(shown[0]).toMatchObject({ title: "Task reminder", tag: "t1", renotify: true, data: { link: `${origin}/dashboard/notifications` } });
    expect(shown.length).toBe(3);
  });
  it("is quiet and short about a new lead while the CRM is in front", async () => {
    const front = worker([{ focused: true, visibilityState: "visible" }]), behind = worker([{ focused: false, visibilityState: "visible" }]);
    for (const at of [front, behind]) await at.push({ kind: "FIRST_CALL", title: "New lead to call", link: "/dashboard", tag: "f1" });
    expect(front.shown[0].silent).toBe(true); expect(front.closed).toEqual(["f1"]);
    expect(behind.shown[0].silent).toBeUndefined(); expect(behind.closed).toEqual([]);
    await front.push({ kind: "BOOKING", title: "A booking", link: "/dashboard" });
    expect(front.shown[1].silent).toBeUndefined();
  });
  it("opens the CRM and nothing else", async () => {
    const at = worker();
    for (const link of ["/dashboard/leads/1", "https://evil.example.test/dashboard", "//evil.example.test/dashboard", "/login", "/dashboardx", "javascript:alert(1)", undefined]) await at.click(link);
    expect(at.opened).toEqual([`${origin}/dashboard/leads/1`, ...Array(6).fill(`${origin}/dashboard`)]);
  });
  it("goes to the window that shows the page already, and moves no other", async () => {
    const at = worker([{ url: `${origin}/dashboard/leads/2` }, { url: `${origin}/dashboard/leads/1` }]);
    await at.click("/dashboard/leads/1");
    expect(at.windows[1].focus).toHaveBeenCalled(); expect(at.windows[0].focus).not.toHaveBeenCalled(); expect(at.opened).toEqual([]);
  });
  it("tells the CRM its new address, and never fails", async () => {
    const at = worker();
    await at.send("pushsubscriptionchange", { oldSubscription: { endpoint: "https://fcm.googleapis.com/old", options: { applicationServerKey: new Uint8Array(65) } } });
    expect(at.asked[0].url).toBe("/api/account/alerts/devices");
    expect(JSON.parse(at.asked[0].body)).toEqual({ subscription: { endpoint: "https://fcm.googleapis.com/new", keys: { p256dh: "p", auth: "a" } }, oldEndpoint: "https://fcm.googleapis.com/old" });
    await at.send("pushsubscriptionchange", {});
    expect(at.asked.length).toBe(1);
  });
});

describe("how it is served", () => {
  it("is asked for afresh, and the pages' policy lets it run, also Caddy's", async () => {
    const config = (await import("../next.config")).default, rules = await config.headers!();
    expect(rules.find((rule) => rule.source === "/push-sw.js")?.headers).toEqual([{ key: "Cache-Control", value: "no-cache" }]);
    expect(rules[0].headers.find((header) => header.key === "Content-Security-Policy")?.value).toContain("worker-src 'self'");
    expect(readFileSync("deploy/vps/caddy/Caddyfile", "utf8").match(/worker-src 'self'/g)?.length).toBe(1);
  });
});

describe("this browser", () => {
  afterEach(() => vi.unstubAllGlobals());
  function browserIs(userAgent: string, more: { touch?: number; permission?: string | null; standalone?: boolean } = {}) {
    const kept = new Map<string, string>(), unsubscribe = vi.fn(async () => true), fetch = vi.fn(async () => ({ status: 200 }));
    const Notification = more.permission === null ? {} : { Notification: { permission: more.permission ?? "default" }, PushManager: class {} };
    vi.stubGlobal("window", { matchMedia: () => ({ matches: !!more.standalone }), localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => kept.set(key, value), removeItem: (key: string) => kept.delete(key) }, ...Notification });
    if (more.permission !== null) vi.stubGlobal("Notification", { permission: more.permission ?? "default" });
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints: more.touch ?? 0, serviceWorker: { getRegistration: async () => ({ pushManager: { getSubscription: async () => ({ unsubscribe }) } }) } });
    vi.stubGlobal("fetch", fetch);
    return { unsubscribe, fetch };
  }
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1", MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1", CHROME = "Mozilla/5.0 (Windows NT 10.0) Chrome/140.0";

  it("says why alerts can't work", () => {
    browserIs(IPHONE); expect(whatStopsAlerts()).toBe("needs-home-screen");
    browserIs(MAC, { touch: 5 }); expect(whatStopsAlerts()).toBe("needs-home-screen");
    browserIs(IPHONE, { standalone: true }); expect(whatStopsAlerts()).toBeNull();
    browserIs(MAC); expect(whatStopsAlerts()).toBeNull();
    browserIs(CHROME, { permission: null }); expect(whatStopsAlerts()).toBe("unsupported");
    browserIs(CHROME, { permission: "denied" }); expect(whatStopsAlerts()).toBe("blocked");
  });
  it("signing out ends them here and names the device; without alerts nothing happens", async () => {
    const { unsubscribe } = browserIs(CHROME);
    expect(leaveAlerts()).toBeNull();
    rememberDevice({ id: "d1", userId: "u1" });
    expect(leaveAlerts()).toBe("d1");
    expect(thisDevice()).toBeNull();
    await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
  });
  it("after a sign-in the same person's go on, somebody else's end, a visitor changes nothing", async () => {
    const { unsubscribe, fetch } = browserIs(CHROME);
    rememberDevice({ id: "d1", userId: "u1" });
    await alertsAfterSignIn({ id: "u1" });
    expect(fetch).toHaveBeenCalledWith("/api/account/alerts/devices/d1", expect.objectContaining({ method: "PATCH" }));
    await alertsAfterSignIn({ id: "u2", isImpersonating: true });
    await alertsAfterSignIn(null);
    expect(unsubscribe).not.toHaveBeenCalled(); expect(thisDevice()).not.toBeNull();
    await alertsAfterSignIn({ id: "u2" });
    expect(unsubscribe).toHaveBeenCalledTimes(1); expect(thisDevice()).toBeNull(); expect(fetch).toHaveBeenCalledTimes(1);
  });
});
