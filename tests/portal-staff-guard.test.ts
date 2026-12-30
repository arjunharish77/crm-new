import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

// Calls every handler of a portal that isn't a read, as somebody who looks at the portal as another person. Each has to
// say no, and before anything else is read or written.
const seen = vi.hoisted(() => ({ touched: [] as string[], document: null as unknown, mode: "VIEW" as "VIEW" | "FILL" }));
const rows = vi.hoisted(() => async (sql: string) => {
  if (/from "Portal" p/.test(sql)) return { name: "Portal", packKey: "education", status: "ACTIVE", settings: {}, versionId: "v1", number: 1 };
  if (/from "PortalVersion"/.test(sql)) return { document: seen.document };
  seen.touched.push(sql); return null;
});
vi.mock("@/lib/db/query", () => ({ queryOne: rows, query: async (sql: string) => { await rows(sql); return []; }, execute: async (sql: string) => { await rows(sql); return 0; }, queryAsSystem: async (sql: string) => { await rows(sql); return []; }, jsonbParam: (value: unknown) => JSON.stringify(value) }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async () => { seen.touched.push("transaction"); throw new Error("TOUCHED"); } }));
vi.mock("@/lib/server/portals/hosts", () => ({ portalForHostname: async () => ({ tenantId: "t", portalId: "p", environment: "LIVE", hostname: "a.example.com", isMain: true, mainHostname: "a.example.com" }), forgetPortalHosts: () => undefined }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: async () => ({ allowed: true }) }));
vi.mock("@/lib/server/portals/staff-session", async (original) => ({ ...(await original<Record<string, unknown>>()), staffSession: async () => ({ id: "a", tenantId: "t", portalId: "p", isTest: false, kind: "PERSON", name: "Person", email: null, phone: null, status: "ACTIVE", staff: { id: "x", mode: seen.mode, submissionId: "mine", user: { id: "u" }, name: "Staff", until: new Date() } }) }));

import { starterDocument } from "@/lib/portals/starters";

const ROOT = "src/app/api/portal";
const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(folder, entry.name)) : entry.name === "route.ts" ? [join(folder, entry.name)] : []));
type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
const address = (file: string) => `/api/portal${file.slice(ROOT.length, -"/route.ts".length)}`;

describe("every handler of a portal that changes something", () => {
  for (const [mode, code] of [["VIEW", "STAFF_VIEW"], ["FILL", "STAFF_FILL"]] as const) it(`says no to a staff session (${mode}) before it does anything`, async () => {
    seen.document = starterDocument({ packKey: "education", name: "Portal" }); seen.mode = mode;
    let asked = 0;
    for (const file of files(ROOT)) {
      const route = await import(resolve(file)) as Record<string, Handler>, path = address(file);
      if (/\/staff\/(?:open|end)$/.test(path)) continue;
      const params = Object.fromEntries([...path.matchAll(/\[([^\]]+)\]/g)].map((match) => [match[1], "another"]));
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) if (typeof route[method] === "function") {
        seen.touched = []; asked += 1;
        const answer = await route[method](new Request(`https://a.example.com${path.replace(/\[[^\]]+\]/g, "another")}`, { method, headers: { host: "a.example.com" }, body: method === "DELETE" ? undefined : "{}" }), { params: Promise.resolve(params) });
        expect([method, path, answer.status, (await answer.json()).code]).toEqual([method, path, 403, code]);
        expect(seen.touched, `${method} ${path}`).toEqual([]);
      }
    }
    expect(asked).toBeGreaterThan(18);
  }, 60_000);
});
