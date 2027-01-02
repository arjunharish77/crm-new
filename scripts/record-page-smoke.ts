/**
 * Local-only real-database check that a record's page in one answer (/api/leads/<id>/page, /api/opportunities/<id>/page;
 * audit of January 2027, FE-01) says to each person exactly what the addresses on their own say: an admin, people with
 * own records, without a module, with hidden fields, a partner, somebody from another workspace, a support visit; with
 * modules on and off. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/record-page-smoke.ts
 */
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { GET as leadPage } from "../src/app/api/leads/[id]/page/route";
import { GET as opportunityPage } from "../src/app/api/opportunities/[id]/page/route";
import { recordPagePaths, recordPageSetupPaths, type RecordPageType } from "../src/lib/record-page-paths";
import { recordPageParts } from "../src/lib/server/record-page";
import { localPool, mcpFixtures, type Person } from "./lib/mcp-smoke";

// What changes from one call to the next by itself.
const TIMED = new Set(["now", "reference", "serverTime", "generatedAt", "requestId"]);
const settled = (value: any): any => Array.isArray(value) ? value.map(settled) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => !TIMED.has(key)).map(([key, one]) => [key, settled(one)])) : value;

async function main() {
  process.env.JWT_SECRET ||= randomBytes(32).toString("hex");
  const pool = localPool(), q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  const make = mcpFixtures(q);
  let checks = 0;
  const same = (got: unknown, want: unknown, label: string) => { assert.deepEqual(got, want, label); checks += 1; };
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks += 1; };
  try {
    const [here, elsewhere] = [await make.workspace("Record page check"), await make.workspace("Record page check, another")];
    const modules = async (status: string) => { for (const key of ["SERVICE_DESK", "PRODUCT_CATALOG", "TELEPHONY", "NEXT_BEST_ACTION", "DATA_PLATFORM", "COMMUNICATIONS_EMAIL", "INTERNAL_TICKETS"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, $4) on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), here, key, status]); };
    await modules("ENABLED");
    const all = { leads: "full", opportunities: "full", activities: "full", tasks: "full", cases: "full" };
    const admin = await make.admin(here), stranger = await make.admin(elsewhere);
    const own = await make.person(here, "own", { recordAccess: "OWN", modules: all });
    const other = await make.person(here, "other", { recordAccess: "OWN", modules: all });
    const noDeals = await make.person(here, "nodeals", { recordAccess: "ALL", modules: { ...all, opportunities: "none", cases: "none" } });
    const noLeads = await make.person(here, "noleads", { recordAccess: "ALL", modules: { ...all, leads: "none" } });
    const partner = await make.person(here, "partner", { isPartnerRole: true, recordAccess: "OWN", modules: all });
    const hidden = await make.person(here, "hidden", { recordAccess: "ALL", modules: all });
    const template = randomUUID();
    const unseen = Object.fromEntries(["email", "phone", "doNotCall", "doNotEmail", "amount"].map((field) => [field, "hidden"]));
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "isActive", "updatedAt") values ($1, $2, 'Hidden fields', $3, true, now())`, [template, here, { fieldPermissions: { lead: unseen, opportunity: unseen } }]);
    await q(`update "User" set "permissionTemplateId" = $1 where id = $2`, [template, hidden.id]);

    const lead = await make.lead(own, "Nila Rao", "+919811100001", "nila@check.invalid");
    const deal = await make.opportunity(own, lead, "MBA", { amount: 5000 });
    await make.opportunity(other, lead, "BBA", { amount: 700 });
    await make.task(own, "Call back", lead);
    await make.task(other, "Somebody else's", lead);
    await make.activity(own, lead, "Spoke about fees");

    const tokens = new Map<string, string>();
    const signIn = async (who: Person, more: Record<string, unknown> = {}) => {
      const sid = randomUUID();
      await q(`insert into "UserSession" (id, "tenantId", "userId", "expiresAt", "isImpersonation") values ($1, $2, $3, now() + interval '1 day', $4)`, [sid, who.tenantId, who.id, !!more.isImpersonating]);
      return jwt.sign({ sub: who.id, sid, tenantId: who.tenantId, roleId: who.roleId, isPlatformAdmin: false, platformAdminId: null, ...more }, process.env.JWT_SECRET!, { expiresIn: "1h" });
    };
    const people: [string, Person][] = [["an admin", admin], ["the owner, own records only", own], ["somebody else, own records only", other], ["without opportunities and cases", noDeals], ["without leads", noLeads], ["a partner", partner], ["with hidden fields", hidden], ["an admin of another workspace", stranger]];
    for (const [label, who] of people) tokens.set(label, await signIn(who));
    tokens.set("a support visit", await signIn(own, { isImpersonating: true, impersonatedBy: admin.id, impersonatorSid: randomUUID() }));

    // A request of its own, as the browser sends it: nothing known beforehand.
    const request = (token: string, path: string) => new Request(`http://localhost:3000/api${path}`, { headers: { authorization: `Bearer ${token}`, cookie: `token=${token}` } });
    const pages = { LEAD: leadPage, OPPORTUNITY: opportunityPage };
    const compare = async (when: string, type: RecordPageType, id: string) => {
      const paths = [...Object.values(recordPagePaths(type, id)), ...Object.values(recordPageSetupPaths(type))] as string[];
      const seen: Record<string, number> = {};
      for (const [label, token] of tokens) {
        const answer = await pages[type](request(token, `/${type === "LEAD" ? "leads" : "opportunities"}/${id}/page?setup=1`), { params: Promise.resolve({ id }) });
        const body = await answer.json() as Record<string, { status: number; body: unknown }>;
        if (answer.status !== 200) {
          // Refused as a whole: then the record itself is refused too.
          const alone = await recordPageParts(type, id, false)[0].get(request(token, paths[0]));
          same(answer.status, alone.status, `${when}, ${label}: the ${type} page is refused like the record`);
          continue;
        }
        for (const part of recordPageParts(type, id, true)) {
          const alone = await part.get(request(token, part.path)), text = await alone.text();
          const want = alone.status >= 500 ? undefined : { status: alone.status, body: settled(text ? JSON.parse(text) : null) };
          const got = body[part.path];
          same(got && { status: got.status, body: settled(got.body) }, want, `${when}, ${label}: ${part.path}`);
          seen[`${alone.status}`] = (seen[`${alone.status}`] ?? 0) + 1;
        }
        same(Object.keys(body).filter((path) => !paths.includes(path)), [], `${when}, ${label}: nothing that isn't asked for`);
      }
      return seen;
    };
    const on = [await compare("modules on", "LEAD", lead), await compare("modules on", "OPPORTUNITY", deal)];
    ok(on.every((seen) => seen["200"] > 40 && seen["403"] > 5), `people are answered and refused: ${JSON.stringify(on)}`);
    ok((await (await leadPage(request(tokens.get("the owner, own records only")!, `/leads/${lead}/page`), { params: Promise.resolve({ id: lead }) })).json() as any)["/lead-statuses"] === undefined, "the setup only when asked for");
    same((await leadPage(request("not-a-session", `/leads/${lead}/page`), { params: Promise.resolve({ id: lead }) })).status, 401, "nobody signed in");

    // Compared with one another both could be wrong: so also that what is hidden is nowhere in the whole answer, and is there for the admin.
    for (const [type, id] of [["LEAD", lead], ["OPPORTUNITY", deal]] as [RecordPageType, string][]) {
      const text = async (label: string) => (await pages[type](request(tokens.get(label)!, `/x/${id}/page?setup=1`), { params: Promise.resolve({ id }) })).text();
      const open = await text("an admin"), closed = await text("with hidden fields");
      for (const [what, value] of [["phone", "9811100001"], ["email", "nila@check.invalid"], ["amount", "5000"]]) same([open.includes(value), closed.includes(value)], [true, false], `${type}: the ${what} is in the admin's answer, and nowhere in that of somebody it is hidden from`);
    }

    await modules("DISABLED");
    await compare("modules off", "LEAD", lead);
    await compare("modules off", "OPPORTUNITY", deal);
    await compare("a record that isn't there", "LEAD", randomUUID());
    console.log(`PASS record-page-smoke: ${checks} checks`);
  } finally {
    await make.cleanUp();
    await pool.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
