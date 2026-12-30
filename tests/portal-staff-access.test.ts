import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import type { PortalForm } from "@/lib/portals/forms";
import { ACCESS_TOKEN, accessOf, formForStaff, formWithout, hidesAQuestion, lockedKeys, locksFor, marksAfter, NO_LOCKS, staffLink, staffMay, withoutHidden } from "@/lib/portals/staff-access";
import { readPortalSettings } from "@/lib/portals/settings";

const ROOT = "src/app/api/portal";
const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(folder, entry.name)) : entry.name === "route.ts" ? [join(folder, entry.name)] : []));
const routes = files(ROOT).map((file) => ({ file, text: readFileSync(file, "utf8"), path: `/api/portal${file.slice(ROOT.length, -"/route.ts".length)}`.replace(/\[[^\]]+\]/g, "x1") }));
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const handlers = (text: string) => [...text.matchAll(/export (?:const|async function|function) ([A-Z]+)\b/g)].map((match) => match[1]).filter((name) => METHODS.includes(name));
const VIEW = { mode: "VIEW" as const, submissionId: "x1" }, FILL = { mode: "FILL" as const, submissionId: "x1" };
/** The staff session itself is all that somebody who looks can change. */
const OWN = ["/api/portal/staff/open", "/api/portal/staff/end"];

describe("every address of a portal asks first", () => {
  it("finds the routes", () => { expect(routes.length).toBeGreaterThan(25); expect(routes.flatMap((route) => handlers(route.text)).length).toBeGreaterThan(30); });
  it("has no handler that doesn't go through the one check", () => {
    const loose: string[] = [];
    for (const { file, text } of routes) for (const method of handlers(text)) {
      const at = text.search(new RegExp(`export (?:const|async function|function) ${method}\\b`)), next = text.slice(at + 10).search(/\nexport /), body = text.slice(at, next < 0 ? undefined : at + 10 + next);
      // siteRoute, openRoute and personRoute begin with siteContext or requireSitePerson, and those with assertStaffMay.
      if (!/^export const [A-Z]+ = (?:siteRoute|openRoute|personRoute)\(/.test(body) && !/\b(?:requireSitePerson|siteContext)\(request\)/.test(body)) loose.push(`${method} ${file}`);
    }
    expect(loose).toEqual([]);
    // A handler hidden behind another way of exporting would slip through the list above.
    for (const { file, text } of routes) expect(/export \{|export \*|export default/.test(text), file).toBe(false);
    const site = readFileSync("src/lib/server/portals/site.ts", "utf8"), http = readFileSync("src/lib/server/portals/site-http.ts", "utf8");
    expect(site).toMatch(/export async function siteContext[\s\S]{0,700}?if \(staff\) assertStaffMay\(staff\.staff, request\);\n\s+return/);
    expect(site).toMatch(/export async function requireSitePerson[\s\S]{0,200}?await siteContext\(request\)/);
    for (const name of ["siteRoute", "personRoute"]) expect(http).toMatch(new RegExp(`export const ${name}[\\s\\S]{0,250}?try \\{\\n\\s+const (?:site = await siteContext\\(request\\)|\\{ site, account \\} = await requireSitePerson\\(request\\))`));
    expect(http).toMatch(/export const openRoute[\s\S]{0,120}?=> siteRoute\(/);
  });
  it("lets somebody who looks change nothing, on any address there is", () => {
    const open: string[] = [];
    for (const { path, text } of routes) for (const method of handlers(text)) if (method !== "GET" && method !== "HEAD" && staffMay(VIEW, method, path)) open.push(`${method} ${path}`);
    expect(open.sort()).toEqual(OWN.map((path) => `POST ${path}`).sort());
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "get", ""]) expect(staffMay(VIEW, method, "/api/portal/submissions/x1")).toBe(false);
  });
  it("keeps somebody who fills in to their one submission", () => {
    const open: string[] = [];
    for (const { path, text } of routes) for (const method of handlers(text)) if (method !== "GET" && staffMay(FILL, method, path)) open.push(`${method} ${path}`);
    expect(open.sort()).toEqual(["DELETE /api/portal/submissions/x1/files/x1", "PATCH /api/portal/submissions/x1", "POST /api/portal/staff/end", "POST /api/portal/staff/open", "POST /api/portal/submissions/x1/files", "POST /api/portal/submissions/x1/send"]);
    const other = { mode: "FILL" as const, submissionId: "x2" };
    for (const [method, path] of [["GET", ""], ["PATCH", ""], ["POST", "/send"], ["POST", "/files"], ["DELETE", "/files/f"], ["GET", "/files/f"]]) expect(staffMay(other, method, `/api/portal/submissions/x1${path}`)).toBe(false);
    for (const path of ["/messages", "/pay/receipts/x1", "/submissions/x1/interview"]) expect(staffMay(FILL, "GET", `/api/portal${path}`)).toBe(false);
  });
  it("isn't talked round by how an address is written", () => {
    for (const path of ["/api/portal/submissions/x2%2f..%2fx1", "/api/portal//submissions/x1", "/api/portal/submissions/x1\\send", "/api/portals/submissions/x1", "/api/leads", "/api/portal/", "/api/portal/submissions/x1/files/a/b/c", "/api/portal/new-thing"]) expect(staffMay(FILL, "GET", path), path).toBe(false);
    expect(staffMay({ mode: "FILL", submissionId: null }, "GET", "/api/portal/submissions/null")).toBe(false);
  });
});

const form = { id: "f", name: "Form", purpose: "SUBMISSION", submitLabel: "Send", successTitle: "", successText: "", steps: [
  { id: "s1", title: "One", fields: [
    { id: "a", key: "name", label: "Name", type: "text", required: true, width: "full", mapTo: "lead.firstName" }, { id: "b", key: "phone", label: "Phone", type: "phone", required: true, width: "full", mapTo: "lead.phone" },
    { id: "c", key: "budget", label: "Budget", type: "select", options: [{ value: "a", label: "A" }], required: true, width: "full", mapTo: "opportunity.custom.budget" },
    { id: "d", key: "why", label: "Why", type: "text", required: true, width: "full", showIf: { match: "all", rules: [{ field: "budget", op: "is", value: "a" }] } }, { id: "e", key: "tick", label: "I agree", type: "consent", required: true, width: "full" },
  ] },
  { id: "s2", title: "Two", showIf: { match: "all", rules: [{ field: "why", op: "filled" }] }, fields: [{ id: "g", key: "more", label: "More", type: "text", required: false, width: "full" }] },
] } as unknown as PortalForm;
const user = (permissions: Record<string, unknown>) => ({ id: "u", role: { permissions: { fieldPermissions: permissions } }, permissionTemplates: [] }) as never;
const admin = { id: "u", isTenantAdmin: true, role: null, permissionTemplates: [] } as never;

describe("what a permission template says about a question", () => {
  it("changes nothing for somebody who may see it all", () => {
    expect(accessOf(admin, "lead.phone")).toBe("editable"); expect(accessOf(admin, undefined)).toBe("editable");
    expect(hidesAQuestion(admin, [form])).toBe(false);
    expect([...lockedKeys(locksFor(admin, form, { ticksAreTheirs: false }))]).toEqual([]);
    expect(formWithout(form, lockedKeys(NO_LOCKS))).toBe(form);
  });
  it("leaves the ticks to the person when they check it themselves", () => { expect([...locksFor(admin, form, { ticksAreTheirs: true }).theirs]).toEqual(["tick"]); });
  it("hides what hangs on a hidden answer too, as it would give it away", () => {
    const locks = locksFor(admin, form, { masked: ["budget"], ticksAreTheirs: false });
    expect([...locks.hidden].sort()).toEqual(["budget", "more", "why"]);
    expect(withoutHidden({ name: "x", budget: "a", why: "b" }, locks)).toEqual({ name: "x" });
    const shown = formForStaff(form, { budget: "a", why: "b" }, locks, () => null), words = JSON.stringify(shown);
    expect(shown.steps.map((step) => step.id)).toEqual(["s1"]);
    for (const secret of ["Budget", "Why", "More"]) expect(words).not.toContain(secret);
    expect(words).toContain("hidden from you");
    expect(formWithout(form, lockedKeys(locks)).steps[0].fields.map((field) => field.key)).toEqual(["name", "phone", "tick"]);
  });
  it("shows what can only be read as words, never as a box", () => {
    const shown = formForStaff(form, { phone: "+91 1" }, { hidden: new Set(), readonly: new Set(["phone"]), theirs: new Set() }, () => "+91 1");
    expect(shown.steps[0].fields[1]).toMatchObject({ type: "paragraph", label: "Phone: +91 1 (you can't change this)" });
  });
  it("reads hidden and read-only fields of the lead", () => {
    const some = user({ leads: { phone: "hidden", name: "readonly", city: "hidden" } });
    expect([accessOf(some, "lead.phone"), accessOf(some, "lead.firstName"), accessOf(some, "lead.custom.city"), accessOf(some, "lead.email")]).toEqual(["hidden", "readonly", "hidden", "editable"]);
    expect(hidesAQuestion(some, [form])).toBe(true);
    const locks = locksFor(some, form, { ticksAreTheirs: false });
    expect([...locks.hidden]).toEqual(["phone"]); expect([...locks.readonly]).toEqual(["name"]);
  });
});

describe("who filled in what", () => {
  it("marks what staff changed and drops the mark when the person changes it", () => {
    const by = { id: "u1", name: "Staff" }, first = marksAfter({}, { a: "1" }, { a: "1", b: "2" }, by, "t1");
    expect(first).toEqual({ marks: { b: { ...by, at: "t1" } }, changed: ["b"] });
    expect(marksAfter(first.marks, { a: "1", b: "2" }, { a: "1", b: "3" }, null, "t2").marks).toEqual({});
    expect(marksAfter(first.marks, { b: "2" }, { b: "2" }, null, "t2").marks).toBe(first.marks);
  });
  it("never keeps an answer", () => { expect(JSON.stringify(marksAfter({}, {}, { a: "secret words" }, { id: "u", name: "S" }, "t"))).not.toContain("secret words"); });
});

describe("the links", () => {
  it("carry the key behind the #, where no server gets it", () => { const url = new URL(staffLink("https://apply.example.com", "sign-in-link", "k".repeat(43))); expect(url.pathname + url.search).toBe("/sign-in-link"); expect(ACCESS_TOKEN.test(url.hash.slice(1))).toBe(true); });
  it("lets the person check it unless the portal says otherwise", () => { expect(readPortalSettings({}).staff.sendIn).toBe("AFTER_CONFIRM"); expect(readPortalSettings({ staff: { sendIn: "BY_STAFF" } }).staff.sendIn).toBe("BY_STAFF"); });
});
