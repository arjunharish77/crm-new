import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

// Communications P3 WP-3O follow-up: the read-only list / read of APPROVED email template versions
// for campaign managers who aren't workspace admins. Covers: the Manage right (role or permission
// template) or a template right (workspace admin) reads; anyone else 403 before any SQL; only
// APPROVED versions of active EMAIL templates are listed or readable (drafts, pending, rejected,
// archived and other channels hidden, 404 by id); another workspace's id is 404; no design JSON,
// stored HTML or editable flag leaves this path; fields the viewer can't read are masked in the
// variables and the sandboxed preview; writes stay admin-only; the composer's picker options.

type Row = Record<string, any>;
const db = vi.hoisted(() => ({ templates: [] as Row[], statements: [] as Array<{ sql: string; params: any[] }> }));
const auth = vi.hoisted(() => ({ requireInternalUser: vi.fn(), requireTenantAdmin: vi.fn() }));
const leads = vi.hoisted(() => ({ getLeadForTenant: vi.fn() }));

const T1 = "tenant_one";
const T2 = "tenant_two";
const norm = (sql: string) => sql.replace(/\s+/g, " ").trim();
const out = (rows: Row[]) => ({ rowCount: rows.length, rows: rows.map((row) => ({ ...row })) });
let seq = 0;

const APPROVED = (r: Row, tenantId: string) => r.tenantId === tenantId && r.channel === "EMAIL" && r.approvalStatus === "APPROVED" && r.isActive === true;

function run(sqlRaw: string, p: any[] = []) {
  const s = norm(sqlRaw);
  db.statements.push({ sql: s, params: p });
  if (/pg_advisory_xact_lock/.test(s)) return out([]);
  if (/from "MessagingSettings"/.test(s)) return out([]);
  if (/from "MarketingSnippet"/.test(s)) return out([]);
  if (/^select 1 from "CommunicationTemplate" where "tenantId" = \$1 and channel = \$2 and lower\(name\)/.test(s)) {
    return out(db.templates.filter((r) => r.tenantId === p[0] && r.channel === p[1] && r.name.toLowerCase() === String(p[2]).toLowerCase() && r.locale === p[3]));
  }
  if (/^insert into "CommunicationTemplate"/.test(s)) {
    seq += 1;
    const row = {
      id: p[0], tenantId: p[1], channel: p[2], name: p[3], subject: p[4], body: p[5], version: p[7], locale: p[8], approvalStatus: "DRAFT", isActive: true,
      createdBy: p[13], createdAt: p[14], updatedAt: p[14], editorType: p[15], designJson: p[16] ? JSON.parse(p[16]) : null, designSchemaVersion: p[17],
      htmlBody: p[18], textBody: p[19], purpose: p[20], folderId: p[21], variableSchema: JSON.parse(p[22]), description: p[23], sourcePlatformTemplateId: p[24],
      contentHash: seq.toString(16).padStart(64, "0"), usedAt: null, sanitizerVersion: p[25] ?? null,
    };
    db.templates.push(row);
    return out([row]);
  }
  const approved = /^select .* from "CommunicationTemplate" where "tenantId" = \$1 and channel = 'EMAIL' and "approvalStatus" = 'APPROVED' and "isActive" = true(.*)$/.exec(s);
  if (approved) {
    if (/and id = \$2/.test(approved[1])) return out(db.templates.filter((r) => APPROVED(r, p[0]) && r.id === p[1]));
    expect(approved[1]).toMatch(/order by lower\(name\) asc, locale asc, version desc limit 500/);
    return out(db.templates.filter((r) => APPROVED(r, p[0])).sort((a, b) => a.name.localeCompare(b.name) || b.version - a.version));
  }
  if (/^select name from "Tenant"/.test(s)) return out([{ name: "One" }]);
  if (/^select name, email from "User"/.test(s)) return out([{ name: "Owner O", email: "owner@one.test" }]);
  throw new Error(`unexpected SQL in test stand-in: ${s.slice(0, 160)}`);
}

vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_ctx: unknown, fn: (tx: any) => Promise<unknown>) => fn({ query: async (sql: string, params?: any[]) => run(sql, params) })),
}));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: vi.fn(async () => "audit") }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 1, resetSeconds: 60 })) }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  listCustomFieldDefinitions: vi.fn(async (tenantId: string, object: string) => (object === "LEAD" && tenantId === T1 ? [{ id: "fd_salary", key: "salary", label: "Salary", type: "NUMBER" }] : [])),
}));
vi.mock("@/lib/server/crm", () => leads);
vi.mock("@/lib/server/auth", () => auth);

import * as svc from "@/lib/server/communication-template-catalogue";
import { templatePickerOptions } from "@/components/communications/campaigns/campaign-composer";
import { ApprovedTemplatePreview, approvedTemplatePath } from "@/components/communications/campaigns/approved-template-preview";

const admin = { id: "u_admin", tenantId: T1, isTenantAdmin: true, role: { permissions: {} } };
// "Email campaigns: Manage" on the role, salary and email hidden from this person.
const manager = { id: "u_mgr", tenantId: T1, isTenantAdmin: false, role: { permissions: { emailCampaignsManage: true, fieldPermissions: { leads: { salary: "hidden", email: "hidden" } } } } };
const managerByTemplate = { id: "u_mgr2", tenantId: T1, isTenantAdmin: false, role: { permissions: {} }, permissionTemplates: [{ permissions: { emailCampaignsManage: true } }] };
const approverOnly = { id: "u_appr", tenantId: T1, isTenantAdmin: false, role: { permissions: { emailCampaignsApprove: true } } };
const plainUser = { id: "u_plain", tenantId: T1, isTenantAdmin: false, role: { permissions: {} } };
const managerT2 = { id: "u_mgr_t2", tenantId: T2, isTenantAdmin: false, role: { permissions: { emailCampaignsManage: true } } };

const pay = { key: "pay", source: "lead" as const, fieldId: "fd_salary", required: false, default: null };
const firstName = { key: "first_name", source: "lead" as const, fieldId: "lead_name", required: false, default: "there" };

async function seed(name: string, status: string, overrides: Row = {}) {
  const created = await svc.createTemplate(admin as any, {
    channel: "EMAIL", name, locale: "en", editorType: "custom_html", purpose: "MARKETING", subject: "Hi {{first_name}}",
    htmlBody: "<p>Hi {{first_name}}, your offer {{pay}}</p><a href=\"{{system.unsubscribe_url}}\">Unsubscribe</a> {{system.postal_address}}",
    textBody: "Hi {{first_name}}, your offer {{pay}} {{system.unsubscribe_url}} {{system.postal_address}}",
    variables: [firstName, pay],
  } as any);
  const row = db.templates.find((r) => r.id === created!.template.id)!;
  Object.assign(row, { approvalStatus: status, ...(status === "APPROVED" ? { approvedAt: "2026-12-01T00:00:00.000Z" } : {}), ...overrides });
  return row;
}

async function code(promise: Promise<unknown>) {
  return promise.then(() => "resolved", (error: unknown) => (error instanceof svc.TemplateCatalogueError ? error.code : `other:${(error as Error).message}`));
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  db.templates = [];
  db.statements = [];
  leads.getLeadForTenant.mockReset();
  auth.requireInternalUser.mockReset();
  auth.requireTenantAdmin.mockReset();
});

describe("who can read approved versions", () => {
  it("a non-admin with Manage (role or permission template) and an admin read; Approve-only, plain users and partners get 403 before any SQL", async () => {
    await seed("Welcome", "APPROVED");
    db.statements = [];
    for (const user of [approverOnly, plainUser, { ...admin, isPartner: true }, { ...manager, isPartner: true }]) {
      expect(await code(svc.listApprovedTemplateVersions(user as any))).toBe("TEMPLATE_READ_FORBIDDEN");
      expect(await code(svc.readApprovedTemplateVersion(user as any, db.templates[0].id))).toBe("TEMPLATE_READ_FORBIDDEN");
    }
    expect(await code(svc.listApprovedTemplateVersions({ ...manager, tenantId: null } as any))).toBe("TENANT_CONTEXT_REQUIRED");
    expect(db.statements).toEqual([]);
    for (const user of [manager, managerByTemplate, admin]) expect((await svc.listApprovedTemplateVersions(user as any)).map((t) => t.name)).toEqual(["Welcome"]);
  });

  it("writes stay admin-only for a campaign manager", async () => {
    expect(await code(svc.listTemplateCatalogue(manager as any))).toBe("FORBIDDEN");
    expect(await code(svc.createTemplate(manager as any, { channel: "EMAIL", name: "X", locale: "en", editorType: "plain", purpose: "MARKETING", subject: "S", textBody: "T", variables: [] } as any))).toBe("FORBIDDEN");
    const row = await seed("Welcome", "APPROVED");
    expect(await code(svc.createTemplateVersion(manager as any, row.id, { editorType: "plain", purpose: "MARKETING", subject: "S", textBody: "T", variables: [] } as any))).toBe("FORBIDDEN");
    expect(await code(svc.getTemplateVersion(manager as any, row.id))).toBe("FORBIDDEN");
    expect(await code(svc.previewTemplateVersion(manager as any, row.id, {}))).toBe("FORBIDDEN");
  });
});

describe("only approved, active email versions", () => {
  it("lists approved versions only, tenant-scoped, without drafts, design, stored HTML or edit flags", async () => {
    const v1 = await seed("Welcome", "APPROVED");
    await seed("Welcome v2 draft", "DRAFT");
    await seed("Pending", "PENDING_APPROVAL");
    await seed("Rejected", "REJECTED");
    await seed("Archived", "APPROVED", { isActive: false });
    await seed("Sms", "APPROVED", { channel: "SMS" });
    await seed("Other workspace", "APPROVED", { tenantId: T2 });
    const before = db.statements.length;
    const list = await svc.listApprovedTemplateVersions(manager as any);
    expect(list.map((t) => [t.name, t.approvalStatus])).toEqual([["Welcome", "APPROVED"]]);
    const [item] = list as any[];
    expect(item.id).toBe(v1.id);
    expect(item.contentHash).toBe(v1.contentHash);
    expect(item).toMatchObject({ version: 1, purpose: "MARKETING", editorType: "custom_html", subject: "Hi {{first_name}}", approvedAt: "2026-12-01T00:00:00.000Z", sendBlockers: [] });
    for (const key of ["designJson", "htmlBody", "textBody", "editable", "usedAt", "createdBy", "folderId"]) expect(item).not.toHaveProperty(key);
    // Field permissions: the salary variable is masked for this viewer, not for an admin.
    expect(item.variables.map((v: { key: string; masked: boolean }) => [v.key, v.masked])).toEqual([["first_name", false], ["pay", true]]);
    const adminList = (await svc.listApprovedTemplateVersions(admin as any)) as any[];
    expect(adminList[0].variables.find((v: { key: string }) => v.key === "pay").masked).toBe(false);
    // Every statement names the session's workspace.
    for (const st of db.statements.slice(before).filter((st) => /"CommunicationTemplate"/.test(st.sql))) expect(st.params[0]).toBe(T1);
    expect(db.statements.slice(before).every((st) => /^select/.test(st.sql))).toBe(true);
  });

  it("reads one approved version with the sandboxed, masked preview; drafts and other workspaces are 404", async () => {
    const row = await seed("Welcome", "APPROVED");
    const draft = await seed("Draft", "DRAFT");
    const pending = await seed("Pending", "PENDING_APPROVAL");
    leads.getLeadForTenant.mockResolvedValue({ id: "lead_1", name: "Asha <Rao>", customFields: { salary: "999999" } });
    const read: any = await svc.readApprovedTemplateVersion(manager as any, row.id, { sampleLeadId: "lead_1" });
    expect(leads.getLeadForTenant).toHaveBeenCalledWith(manager, "lead_1");
    expect(read.template.id).toBe(row.id);
    expect(read.template).not.toHaveProperty("htmlBody");
    expect(read.preview.htmlAvailable).toBe(true);
    expect(read.preview.html).toContain("Content-Security-Policy");
    expect(read.preview.html).toContain("Hi Asha &lt;Rao&gt;");
    expect(read.preview.html).toContain("•••");
    expect(JSON.stringify(read)).not.toContain("999999");
    expect(read.preview.masked).toEqual(["pay"]);
    expect(read.preview.html).not.toMatch(/\shref=/);

    expect(await code(svc.readApprovedTemplateVersion(manager as any, draft.id))).toBe("TEMPLATE_NOT_FOUND");
    expect(await code(svc.readApprovedTemplateVersion(manager as any, pending.id))).toBe("TEMPLATE_NOT_FOUND");
    expect(await code(svc.readApprovedTemplateVersion(managerT2 as any, row.id))).toBe("TEMPLATE_NOT_FOUND");
    expect(await svc.listApprovedTemplateVersions(managerT2 as any)).toEqual([]);
  });
});

describe("routes", () => {
  it("non-admin with Manage: 200 approved only; without the right 403; a draft id 404; another workspace 404; strict query; no-store", async () => {
    const row = await seed("Welcome", "APPROVED");
    const draft = await seed("Draft", "DRAFT");
    const list = await import("@/app/api/communications/templates/approved/route");
    const item = await import("@/app/api/communications/templates/approved/[id]/route");

    auth.requireInternalUser.mockResolvedValue(manager);
    const ok = await list.GET(new Request("http://x.test/api/communications/templates/approved"));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    expect((await ok.json()).map((t: { id: string }) => t.id)).toEqual([row.id]);
    const strict = await list.GET(new Request("http://x.test/api/communications/templates/approved?tenantId=tenant_two"));
    expect(strict.status).toBe(400);

    const one = await item.GET(new Request("http://x.test/api/communications/templates/approved/x?loadImages=true"), params(row.id));
    expect(one.status).toBe(200);
    expect((await one.json()).preview.html).toContain("img-src https:");
    expect((await item.GET(new Request("http://x.test"), params(draft.id))).status).toBe(404);
    expect((await item.GET(new Request("http://x.test"), params("../etc"))).status).toBe(404);
    expect((await item.GET(new Request("http://x.test/?tenantId=x"), params(row.id))).status).toBe(400);

    auth.requireInternalUser.mockResolvedValue(managerT2);
    expect((await item.GET(new Request("http://x.test"), params(row.id))).status).toBe(404);

    auth.requireInternalUser.mockResolvedValue(plainUser);
    const forbidden = await list.GET(new Request("http://x.test/api/communications/templates/approved"));
    expect(forbidden.status).toBe(403);
    expect((await forbidden.json()).errorCode).toBe("TEMPLATE_READ_FORBIDDEN");
    expect((await item.GET(new Request("http://x.test"), params(row.id))).status).toBe(403);

    auth.requireInternalUser.mockRejectedValue(new Error("FORBIDDEN")); // partners
    expect((await list.GET(new Request("http://x.test/api/communications/templates/approved"))).status).toBe(403);
    auth.requireInternalUser.mockRejectedValue(new Error("UNAUTHORIZED"));
    expect((await list.GET(new Request("http://x.test/api/communications/templates/approved"))).status).toBe(401);
  });
});

describe("composer picker", () => {
  const view = (id: string, extra: Partial<Record<string, unknown>> = {}) => ({ id, channel: "EMAIL", name: "Welcome", locale: "en", version: 3, approvalStatus: "APPROVED" as const, approvedAt: null, editorType: "blocks" as const, purpose: "MARKETING" as const, subject: "Hi", description: null, variables: [], contentHash: null, sendBlockers: [], ...extra });

  it("lists approved versions, flags not-ready ones, and keeps a used but unlisted version selectable", () => {
    expect(templatePickerOptions(null, ["tpl_x"])).toEqual([]);
    const options = templatePickerOptions([view("tpl_1"), view("tpl_2", { locale: "hi", sendBlockers: ["TEMPLATE_PURPOSE_REQUIRED"] })], ["tpl_1", "tpl_old", null, "", "tpl_old"]);
    expect(options).toEqual([
      { id: "tpl_1", label: "Welcome · v3" },
      { id: "tpl_2", label: "Welcome · v3 · hi · not ready" },
      { id: "tpl_old", label: "Current choice (not an approved version)" },
    ]);
  });

  it("the preview reads the approved-version API and renders in the empty sandbox", () => {
    expect(approvedTemplatePath("tpl_1")).toBe("/communications/templates/approved/tpl_1");
    expect(approvedTemplatePath("tpl 1", true)).toBe("/communications/templates/approved/tpl%201?loadImages=true");
    const html = renderToStaticMarkup(createElement(ApprovedTemplatePreview, { templateId: "tpl_1" }));
    expect(html).toContain("data-approved-template-preview");
    expect(html).toContain("Rendering…");
  });
});
