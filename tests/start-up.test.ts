import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leaveNotice, openAfresh, takeNotice } from "@/lib/fresh-page";
import { takeHanded } from "@/lib/handed-answers";
import { registerSessionCache, resetSessionCaches, setSessionCacheScope } from "@/lib/session-cache-registry";
import { handOverStartUp, readStartUpAnswer } from "@/lib/start-up";
import { START_UP_SCRIPT } from "@/lib/start-up-script";
import { forgetRecentNames } from "@/lib/storage";

// The start of a page of the CRM: one request, asked before the page's own files are there (audit of January 2027, FE-03).
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function runScript(pathname: string, { saved = null as string | null, width = 1400, storage = true } = {}) {
  const attributes: Record<string, string> = {}, fetch = vi.fn(() => Promise.reject(new Error("offline")));
  const window: Record<string, any> = {};
  runInNewContext(START_UP_SCRIPT, {
    window, fetch, innerWidth: width, location: { pathname }, Date,
    localStorage: { getItem: () => { if (!storage) throw new Error("blocked"); return saved; } },
    document: { documentElement: { setAttribute: (name: string, value: string) => { attributes[name] = value; } } },
  });
  return { attributes, fetch, window };
}

describe("the script in the head", () => {
  it("is in the first HTML of every page", () => {
    expect(readFileSync("src/app/layout.tsx", "utf8")).toContain("__html: START_UP_SCRIPT");
  });

  it("asks once on a page of the CRM and of the platform, and nowhere else", () => {
    for (const path of ["/dashboard", "/dashboard/leads/1", "/platform-admin/tenants"]) {
      const { fetch, window } = runScript(path);
      expect(fetch.mock.calls).toEqual([["/api/start-up", { credentials: "same-origin" }]]);
      expect(window.__startUp.response).toBeTruthy();
    }
    for (const path of ["/", "/login", "/change-password", "/help/dashboard", "/dashboards", "/f/enquiry"]) {
      const { fetch, attributes } = runScript(path);
      expect(fetch, path).not.toHaveBeenCalled();
      expect(attributes).toEqual({});
    }
  });

  it("says how wide the menu will be, by the rule of the page itself", () => {
    const menu = (options: object) => runScript("/dashboard", options).attributes["data-menu"];
    expect([menu({ width: 1400 }), menu({ width: 1199 }), menu({ saved: "false" }), menu({ saved: "true", width: 900 }), menu({ storage: false })]).toEqual(["open", "rail", "rail", "open", "open"]);
  });
});

describe("the answer", () => {
  const ask = vi.fn();
  beforeEach(() => { ask.mockReset(); vi.stubGlobal("fetch", ask); vi.stubGlobal("window", { location: { pathname: "/dashboard/leads", search: "?page=2", origin: "http://crm.test" } }); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const early = (response: Promise<Response>, age = 0) => { (window as any).__startUp = { at: Date.now() - age, response }; };

  it("is the one asked for early, once", async () => {
    early(Promise.resolve(answer({ user: { id: "u-1" }, answers: {} })));
    ask.mockImplementation(async () => answer({ user: { id: "u-2" }, answers: {} }));
    expect((await readStartUpAnswer())?.user?.id).toBe("u-1");
    expect(ask).not.toHaveBeenCalled();
    expect((await readStartUpAnswer())?.user?.id).toBe("u-2");
    expect(ask).toHaveBeenCalledWith("/api/start-up", { credentials: "same-origin" });
  });

  it("is asked for again when the early one is too old", async () => {
    early(Promise.resolve(answer({ user: { id: "u-1" }, answers: {} })), 61_000);
    ask.mockImplementation(async () => answer({ user: { id: "u-2" }, answers: {} }));
    expect((await readStartUpAnswer())?.user?.id).toBe("u-2");
  });

  it("tells nobody signed in from not knowing", async () => {
    early(Promise.resolve(answer({ message: "Unauthorized" }, 401)));
    expect(await readStartUpAnswer()).toEqual({ user: null, signInAt: "/login?expired=true&from=%2Fdashboard%2Fleads%3Fpage%3D2" });
    early(Promise.resolve(new Response("{}", { status: 401, headers: { "x-auth-reason": "network" } })));
    expect(await readStartUpAnswer()).toEqual({ user: null, signInAt: "/login?network=blocked&from=%2Fdashboard%2Fleads%3Fpage%3D2" });
    early(Promise.resolve(answer({}, 503)));
    expect(await readStartUpAnswer()).toBeNull();
    const broken = Promise.reject(new Error("offline"));
    broken.catch(() => undefined);
    early(broken);
    expect(await readStartUpAnswer()).toBeNull();
  });

  it("waits for the part of the page that asks, and is never another person's", async () => {
    setSessionCacheScope({ tenantId: "t-1", userId: "u-1" });
    handOverStartUp({ "/branding": { status: 200, body: { name: "Demo" } } });
    expect(await (await takeHanded("/branding"))!.json()).toEqual({ name: "Demo" });
    expect(takeHanded("/branding")).toBeNull();
    handOverStartUp({ "/branding": { status: 200, body: { name: "Demo" } } });
    setSessionCacheScope({ tenantId: "t-1", userId: "u-2" });
    expect(takeHanded("/branding")).toBeNull();
    setSessionCacheScope({});
    resetSessionCaches();
  });
});

describe("another person from here on", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("opens the page from the start, in place of the old one, with nothing kept", () => {
    const replace = vi.fn(), reset = vi.fn();
    vi.stubGlobal("window", { location: { replace } });
    const unregister = registerSessionCache(() => { expect(replace).not.toHaveBeenCalled(); reset(); });
    openAfresh("/login");
    unregister();
    expect(reset).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/login");
  });

  it("carries words to the sign-in page once, and does without where storage is blocked", () => {
    const kept = new Map<string, string>();
    vi.stubGlobal("sessionStorage", { setItem: (k: string, v: string) => kept.set(k, v), getItem: (k: string) => kept.get(k) ?? null, removeItem: (k: string) => kept.delete(k) });
    leaveNotice("The visit has ended.");
    expect([takeNotice(), takeNotice()]).toEqual(["The visit has ended.", null]);
    vi.stubGlobal("sessionStorage", undefined);
    expect(() => leaveNotice("x")).not.toThrow();
    expect(takeNotice()).toBeNull();
  });

  // FE-19: a session that ended by itself leaves no names behind.
  it("the sign-in page forgets the names opened lately and the last person's menu, and keeps unsent forms", () => {
    const kept: Record<string, string> = { "crm.recentRecords@t:u-1": "[]", "crm.recentRecords@t:u-2": "[]", "crm.recentRecords": "[]", "unnatify.personalization": "{}", "crm-context-form-draft:x@t:u-1": "{}", "crm.favoriteRecords@t:u-1": "[]", "sidebar-open": "true" };
    vi.stubGlobal("window", { localStorage: { get length() { return Object.keys(kept).length; }, key: (i: number) => Object.keys(kept)[i] ?? null, removeItem: (k: string) => { delete kept[k]; } } });
    forgetRecentNames();
    expect(Object.keys(kept)).toEqual(["crm-context-form-draft:x@t:u-1", "crm.favoriteRecords@t:u-1", "sidebar-open"]);
    expect(readFileSync("src/app/login/page.tsx", "utf8")).toContain("forgetRecentNames();");
  });

  it("signing in, a new password and a Super Admin's visit all start that way", () => {
    for (const file of ["src/app/login/page.tsx", "src/app/change-password/page.tsx", "src/app/platform-admin/tenants/[id]/page.tsx", "src/app/platform-admin/privileged-actions/page.tsx", "src/components/layout/impersonation-banner.tsx"]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).toContain("openAfresh(");
      expect(source, file).not.toMatch(/await login\(\)/);
    }
  });
});
