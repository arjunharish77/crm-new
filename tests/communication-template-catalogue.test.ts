import { beforeEach, describe, expect, it, vi } from "vitest";

// P3 WP-3B: the catalogue service and routes against an in-memory stand-in for the tables. Covers:
// Tenant Admins only (partners and plain users refused); the workspace always comes from the session
// (every statement names it, another workspace's ids are 404); strict bodies; immutability (frozen
// versions refused before SQL, trigger refusals mapped to 409); optimistic draft edits; one audit row
// per write without content; masked preview of fields the viewer can't read; the test-send stub.

type Row = Record<string, any>;
const db = vi.hoisted(() => ({ templates: [] as Row[], folders: [] as Row[], platform: [] as Row[], statements: [] as Array<{ sql: string; params: any[] }>, failUpdateWith: null as string | null }));
const audit = vi.hoisted(() => ({ rows: [] as any[] }));
const auth = vi.hoisted(() => ({ requireTenantAdmin: vi.fn() }));

const T1 = "tenant_one";
const T2 = "tenant_two";

function norm(sql: string) {
  return sql.replace(/\s+/g, " ").trim();
}
const out = (rows: Row[]) => ({ rowCount: rows.length, rows: rows.map((row) => ({ ...row })) });
let seq = 0;
function hash() {
  seq += 1;
  return seq.toString(16).padStart(64, "0");
}

// Answers the statements src/lib/server/communication-template-catalogue.ts issues (tenant honoured).
function run(sqlRaw: string, p: any[] = []) {
  const s = norm(sqlRaw);
  db.statements.push({ sql: s, params: p });
  if (/pg_advisory_xact_lock/.test(s)) return out([]);
  if (/from "MessagingSettings"/.test(s)) return out([]);
  if (/from "MarketingSnippet"/.test(s)) return out([]);
  if (/^select 1 from "CommunicationTemplate" where "tenantId" = \$1 and channel = \$2 and lower\(name\)/.test(s)) {
    return out(db.templates.filter((r) => r.tenantId === p[0] && r.channel === p[1] && r.name.toLowerCase() === String(p[2]).toLowerCase() && r.locale === p[3]));
  }
  if (/^select 1 from "CommunicationTemplate" where "tenantId" = \$1 and channel = 'EMAIL' and lower\(name\)/.test(s)) {
    return out(db.templates.filter((r) => r.tenantId === p[0] && r.name.toLowerCase() === String(p[1]).toLowerCase() && r.locale === p[2]));
  }
  if (/from "CommunicationTemplate" where "tenantId" = \$1 and id = \$2/.test(s) && /^select/.test(s)) return out(db.templates.filter((r) => r.tenantId === p[0] && r.id === p[1]));
  if (/from "CommunicationTemplate" where "tenantId" = \$1 and channel = \$2 and name = \$3 and locale = \$4 order by version desc/.test(s)) {
    const rows = db.templates.filter((r) => r.tenantId === p[0] && r.channel === p[1] && r.name === p[2] && r.locale === p[3]).sort((a, b) => b.version - a.version);
    return out(/limit 1/.test(s) ? rows.slice(0, 1) : rows);
  }
  if (/^select id from "CommunicationTemplateFolder" where "tenantId" = \$1 and id = \$2/.test(s)) return out(db.folders.filter((r) => r.tenantId === p[0] && r.id === p[1]));
  if (/^insert into "CommunicationTemplate"/.test(s)) {
    const row = {
      id: p[0], tenantId: p[1], channel: p[2], name: p[3], subject: p[4], body: p[5], tokens: p[6], version: p[7], locale: p[8], approvalStatus: "DRAFT",
      declaredTokens: p[9], tokenDefaults: JSON.parse(p[10]), lockedHeader: p[11], lockedFooter: p[12], isActive: true, createdBy: p[13], createdAt: p[14], updatedAt: p[14],
      editorType: p[15], designJson: p[16] ? JSON.parse(p[16]) : null, designSchemaVersion: p[17], htmlBody: p[18], textBody: p[19], purpose: p[20], folderId: p[21],
      variableSchema: JSON.parse(p[22]), description: p[23], sourcePlatformTemplateId: p[24], contentHash: hash(), usedAt: null, sanitizerVersion: p[25] ?? null,
    };
    db.templates.push(row);
    return out([row]);
  }
  if (/^update "CommunicationTemplate" set subject = \$3/.test(s)) {
    if (db.failUpdateWith) throw Object.assign(new Error(db.failUpdateWith), { code: "42501" });
    const row = db.templates.find((r) => r.tenantId === p[0] && r.id === p[1] && r.contentHash === p[16] && r.approvalStatus === "DRAFT" && !r.usedAt);
    if (!row) return out([]);
    Object.assign(row, { subject: p[2], body: p[3], htmlBody: p[10], textBody: p[11], editorType: p[7], purpose: p[12], variableSchema: JSON.parse(p[13]), sanitizerVersion: p[17] ?? null, contentHash: hash() });
    return out([row]);
  }
  if (/^update "CommunicationTemplate" set "isActive"/.test(s)) {
    const rows = db.templates.filter((r) => r.tenantId === p[0] && r.channel === p[1] && r.name === p[2] && r.locale === p[3] && r.isActive !== p[4]);
    rows.forEach((r) => (r.isActive = p[4]));
    return { rowCount: rows.length, rows: [] };
  }
  // TB-22 rename (migration 0207): another family with the new name (any case), then every version renamed.
  if (/^select 1 from "CommunicationTemplate" where "tenantId" = \$1 and channel = \$2 and locale = \$3 and lower\(name\) = lower\(\$4\) and name <> \$5/.test(s)) {
    return out(db.templates.filter((r) => r.tenantId === p[0] && r.channel === p[1] && r.locale === p[2] && r.name.toLowerCase() === String(p[3]).toLowerCase() && r.name !== p[4]).slice(0, 1));
  }
  if (/^update "CommunicationTemplate" set name = \$5/.test(s)) {
    const rows = db.templates.filter((r) => r.tenantId === p[0] && r.channel === p[1] && r.name === p[2] && r.locale === p[3]);
    rows.forEach((r) => (r.name = p[4]));
    return { rowCount: rows.length, rows: [] };
  }
  if (/^update "CommunicationTemplate" set "usedAt"/.test(s)) {
    const rows = db.templates.filter((r) => r.tenantId === p[0] && r.id === p[1] && !r.usedAt);
    rows.forEach((r) => (r.usedAt = new Date().toISOString()));
    return { rowCount: rows.length, rows: [] };
  }
  if (/^insert into "CommunicationTemplateFolder"/.test(s)) {
    if (db.folders.some((f) => f.tenantId === p[1] && f.name.toLowerCase() === String(p[2]).toLowerCase())) {
      throw Object.assign(new Error('duplicate key value violates unique constraint "CommunicationTemplateFolder_tenant_name_key"'), { code: "23505" });
    }
    const row = { id: p[0], tenantId: p[1], name: p[2], createdAt: p[4], updatedAt: p[4] };
    db.folders.push(row);
    return out([row]);
  }
  if (/^delete from "CommunicationTemplateFolder"/.test(s)) {
    const gone = db.folders.filter((f) => f.tenantId === p[0] && f.id === p[1]);
    db.folders = db.folders.filter((f) => !gone.includes(f));
    return out(gone);
  }
  if (/from "PlatformCommunicationTemplate" where id = \$1 and status = 'PUBLISHED'/.test(s)) return out(db.platform.filter((r) => r.id === p[0] && r.status === "PUBLISHED"));
  if (/from "PlatformCommunicationTemplate" where status = 'PUBLISHED'/.test(s)) return out(db.platform.filter((r) => r.status === "PUBLISHED"));
  if (/^select name from "Tenant"/.test(s)) return out([{ name: p[0] === T1 ? "One" : "Two" }]);
  if (/^select name, email from "User"/.test(s)) return out([{ name: "Owner O", email: "owner@one.test" }]);
  throw new Error(`unexpected SQL in test stand-in: ${s.slice(0, 160)}`);
}

vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_ctx: unknown, fn: (tx: any) => Promise<unknown>) => fn({ query: async (sql: string, params?: any[]) => run(sql, params) })),
}));
vi.mock("@/lib/server/audit-write", () => ({ writeAuditRow: vi.fn(async (user: any, row: any) => { audit.rows.push({ user, row }); return "audit"; }) }));
vi.mock("@/lib/server/rate-limit", () => ({ checkRateLimit: vi.fn(async () => ({ allowed: true, remaining: 1, resetSeconds: 60 })) }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  listCustomFieldDefinitions: vi.fn(async (tenantId: string, object: string) =>
    object === "LEAD" && tenantId === T1 ? [{ id: "fd_salary", key: "salary", label: "Salary", type: "NUMBER" }, { id: "fd_city", key: "city", label: "City", type: "TEXT" }] : []),
}));
const leads = vi.hoisted(() => ({ getLeadForTenant: vi.fn() }));
vi.mock("@/lib/server/crm", () => leads);
vi.mock("@/lib/server/auth", () => auth);
const legacyApproval = vi.hoisted(() => ({ setTemplateApprovalStatusForTenant: vi.fn(async (_user: unknown, id: string, status: string) => ({ id, approvalStatus: status })) }));
vi.mock("@/lib/server/communications", () => legacyApproval);

import * as svc from "@/lib/server/communication-template-catalogue";

const admin = { id: "u_admin", tenantId: T1, isTenantAdmin: true, role: { permissions: {} } };
const viewerNoSalary = { id: "u_viewer", tenantId: T1, isTenantAdmin: true, role: { permissions: { fieldPermissions: { leads: { salary: "hidden", email: "hidden" } } } } };
const adminT2 = { id: "u_admin2", tenantId: T2, isTenantAdmin: true, role: { permissions: {} } };

const footer = { type: "footer", id: "f" };
const design = { schemaVersion: 1, type: "email", blocks: [{ type: "text", id: "t", content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hi " }, { type: "variable", attrs: { key: "first_name" } }] }] } }, footer] };
const firstName = { key: "first_name", source: "lead" as const, fieldId: "lead_name", required: false, default: "there" };
const createInput = (name = "Welcome") => ({ channel: "EMAIL" as const, name, locale: "en", editorType: "blocks" as const, purpose: "MARKETING" as const, subject: "Hi {{first_name}}", designJson: design, variables: [firstName] });

async function code(promise: Promise<unknown>) {
  return promise.then(() => "resolved", (error: unknown) => (error instanceof svc.TemplateCatalogueError ? error.code : `other:${(error as Error).message}`));
}

beforeEach(() => {
  db.templates = [];
  db.folders = [];
  db.platform = [];
  db.statements = [];
  db.failUpdateWith = null;
  audit.rows = [];
  leads.getLeadForTenant.mockReset();
  auth.requireTenantAdmin.mockReset();
});

describe("access", () => {
  it("refuses partners, non-admins and sessions without a workspace", async () => {
    expect(await code(svc.listTemplateCatalogue({ id: "p", tenantId: T1, isTenantAdmin: true, isPartner: true }))).toBe("FORBIDDEN");
    expect(await code(svc.listTemplateCatalogue({ id: "u", tenantId: T1, isTenantAdmin: false }))).toBe("FORBIDDEN");
    expect(await code(svc.createTemplate({ id: "u", tenantId: null, isTenantAdmin: true }, createInput() as any))).toBe("TENANT_CONTEXT_REQUIRED");
    expect(db.statements).toEqual([]);
  });
});

describe("create, versions and immutability", () => {
  it("creates version 1 in the session's workspace and audits it without content", async () => {
    const created = await svc.createTemplate(admin, createInput() as any);
    expect(created?.template).toMatchObject({ version: 1, approvalStatus: "DRAFT", editorType: "blocks", purpose: "MARKETING", editable: true, sendBlockers: [] });
    // P3 WP-3C: the save rendered the design and stored the HTML, the text part and the sanitizer version.
    expect(db.templates[0].htmlBody).toContain("<!DOCTYPE html>");
    expect(db.templates[0].htmlBody).toContain("Hi {{first_name}}");
    expect(db.templates[0].sanitizerVersion).toBe("email-html-1+sanitize-html@2.18.2");
    expect(db.templates[0]).toMatchObject({ tenantId: T1, declaredTokens: ["first_name"], tokenDefaults: { first_name: "there" } });
    expect(db.templates[0].body).toContain("Hi {{first_name}}");
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].row).toMatchObject({ action: "COMMUNICATION_TEMPLATE_CREATED", entityType: "COMMUNICATION_TEMPLATE" });
    expect(JSON.stringify(audit.rows[0].row.after)).not.toContain("Hi ");
    expect(await code(svc.createTemplate(admin, createInput("welcome") as any))).toBe("TEMPLATE_NAME_TAKEN");
  });

  it("every statement names the session's workspace; another workspace's ids are not found", async () => {
    const created = await svc.createTemplate(admin, createInput() as any);
    const id = created!.template.id;
    for (const statement of db.statements) {
      if (!/"CommunicationTemplate"|"CommunicationTemplateFolder"|"MarketingSnippet"|"MessagingSettings"/.test(statement.sql)) continue;
      // Inserts carry (id, tenantId, ...); every other statement filters on $1 = the workspace.
      expect(/^insert/.test(statement.sql) ? statement.params[1] : statement.params[0]).toBe(T1);
    }
    expect(await code(svc.getTemplateVersion(adminT2, id))).toBe("TEMPLATE_NOT_FOUND");
    expect(await code(svc.updateDraftVersion(adminT2, id, { ...createInput(), expectedContentHash: db.templates[0].contentHash } as any))).toBe("TEMPLATE_NOT_FOUND");
    expect(await code(svc.createTemplateVersion(adminT2, id, createInput() as any))).toBe("TEMPLATE_NOT_FOUND");
    expect(await code(svc.previewTemplateVersion(adminT2, id, {}))).toBe("TEMPLATE_NOT_FOUND");
    expect(await code(svc.testSendTemplateVersion(adminT2, id))).toBe("TEMPLATE_NOT_FOUND");
    expect(db.templates).toHaveLength(1);
  });

  it("edits a draft in place with the content hash; refuses stale hashes and frozen versions", async () => {
    const created = await svc.createTemplate(admin, createInput() as any);
    const id = created!.template.id;
    const firstHash = db.templates[0].contentHash;
    const { channel: _c, name: _n, locale: _l, ...content } = createInput();
    const edited = await svc.updateDraftVersion(admin, id, { ...content, subject: "Hello {{first_name}}", expectedContentHash: firstHash } as any);
    expect(edited?.template.subject).toBe("Hello {{first_name}}");
    expect(await code(svc.updateDraftVersion(admin, id, { ...content, expectedContentHash: firstHash } as any))).toBe("TEMPLATE_VERSION_CHANGED");
    for (const frozen of [{ approvalStatus: "PENDING_APPROVAL" }, { approvalStatus: "APPROVED" }, { approvalStatus: "REJECTED" }, { approvalStatus: "DRAFT", usedAt: "2026-12-14T00:00:00Z" }]) {
      Object.assign(db.templates[0], { approvalStatus: "DRAFT", usedAt: null }, frozen);
      const before = db.statements.length;
      expect(await code(svc.updateDraftVersion(admin, id, { ...content, expectedContentHash: db.templates[0].contentHash } as any))).toBe("TEMPLATE_VERSION_IMMUTABLE");
      expect(db.statements.slice(before).some((st) => /^update/.test(st.sql))).toBe(false);
    }
  });

  it("maps the database trigger's refusal to 409 TEMPLATE_VERSION_IMMUTABLE", async () => {
    const created = await svc.createTemplate(admin, createInput() as any);
    db.failUpdateWith = "COMM_TEMPLATE_VERSION_IMMUTABLE: create a new version to change this template";
    const { channel: _c, name: _n, locale: _l, ...content } = createInput();
    const error = await svc.updateDraftVersion(admin, created!.template.id, { ...content, expectedContentHash: db.templates[0].contentHash } as any).catch((e) => e);
    expect(error).toBeInstanceOf(svc.TemplateCatalogueError);
    expect([error.code, error.status]).toEqual(["TEMPLATE_VERSION_IMMUTABLE", 409]);
  });

  it("a change to an approved version is a new DRAFT version in the same family", async () => {
    const created = await svc.createTemplate(admin, createInput() as any);
    db.templates[0].approvalStatus = "APPROVED";
    db.templates[0].lockedFooter = "Locked";
    const { channel: _c, name: _n, locale: _l, ...content } = createInput();
    const next = await svc.createTemplateVersion(admin, created!.template.id, { ...content, subject: "v2 {{first_name}}" } as any);
    expect(next?.template).toMatchObject({ version: 2, approvalStatus: "DRAFT", name: "Welcome" });
    expect(db.templates[0]).toMatchObject({ approvalStatus: "APPROVED", subject: "Hi {{first_name}}" });
    expect(db.templates[1].lockedFooter).toBe("Locked");
    expect(audit.rows.at(-1).row.action).toBe("COMMUNICATION_TEMPLATE_VERSION_CREATED");
  });

  it("refuses invalid content with issue codes and writes nothing", async () => {
    const error = await svc.createTemplate(admin, { ...createInput(), subject: "{{unknown_var}}" } as any).catch((e) => e);
    expect(error.code).toBe("TEMPLATE_CONTENT_INVALID");
    expect(error.issues.map((i: any) => i.code)).toContain("TEMPLATE_VARIABLE_UNKNOWN");
    const forbidden = await svc.createTemplate(viewerNoSalary, { ...createInput(), variables: [firstName, { key: "pay", source: "lead", fieldId: "fd_salary" }], subject: "{{pay}}" } as any).catch((e) => e);
    expect(forbidden.issues.map((i: any) => i.code)).toContain("TEMPLATE_VARIABLE_FIELD_FORBIDDEN");
    expect(db.templates).toHaveLength(0);
    expect(audit.rows).toHaveLength(0);
  });

  it("markTemplateVersionUsed sets the mark once and refuses other workspaces' ids", async () => {
    const created = await svc.createTemplate(admin, createInput() as any);
    const tx = { query: async (sql: string, params?: any[]) => run(sql, params) };
    await svc.markTemplateVersionUsed(tx as any, T1, created!.template.id);
    const first = db.templates[0].usedAt;
    expect(first).toBeTruthy();
    await svc.markTemplateVersionUsed(tx as any, T1, created!.template.id);
    expect(db.templates[0].usedAt).toBe(first);
    expect(await code(svc.markTemplateVersionUsed(tx as any, T2, created!.template.id))).toBe("TEMPLATE_NOT_FOUND");
  });
});

describe("folders, archive and the system catalogue", () => {
  it("creates folders (name unique), moves and archives templates, audits each write", async () => {
    const folder = await svc.createTemplateFolder(admin, { name: "Admissions" });
    expect(await code(svc.createTemplateFolder(admin, { name: "admissions" }))).toBe("FOLDER_NAME_TAKEN");
    expect(await code(svc.createTemplate(admin, { ...createInput(), folderId: "missing_folder" } as any))).toBe("FOLDER_NOT_FOUND");
    const created = await svc.createTemplate(admin, { ...createInput(), folderId: folder!.id } as any);
    expect(db.templates[0].folderId).toBe(folder!.id);
    expect(await svc.setTemplateArchived(admin, created!.template.id, true)).toEqual({ archived: true, changedVersions: 1 });
    expect(await code(svc.deleteTemplateFolder(adminT2, folder!.id))).toBe("FOLDER_NOT_FOUND");
    expect(await svc.deleteTemplateFolder(admin, folder!.id)).toEqual({ deleted: true });
    expect(audit.rows.map((a) => a.row.action)).toEqual([
      "COMMUNICATION_TEMPLATE_FOLDER_CREATED",
      "COMMUNICATION_TEMPLATE_CREATED",
      "COMMUNICATION_TEMPLATE_ARCHIVED",
      "COMMUNICATION_TEMPLATE_FOLDER_DELETED",
    ]);
  });

  it("clones only published system templates, re-validated for this workspace", async () => {
    db.platform.push(
      { id: "starter_a", templateKey: "starter.a", version: 1, locale: "en", name: "A", purpose: "MARKETING", editorType: "blocks", subject: "Hi {{first_name}}", designJson: design, designSchemaVersion: 1, textBody: "x", variableSchema: [firstName], contentHash: "c".repeat(64), status: "PUBLISHED" },
      { id: "starter_draft", templateKey: "starter.b", version: 1, locale: "en", name: "B", purpose: "MARKETING", editorType: "plain", subject: "S", textBody: "x", variableSchema: [], status: "DRAFT" },
    );
    expect((await svc.listSystemTemplates(admin)).map((t) => t.id)).toEqual(["starter_a"]);
    const clone = await svc.cloneSystemTemplate(admin, "starter_a", { name: "My newsletter" });
    expect(clone?.template).toMatchObject({ version: 1, approvalStatus: "DRAFT", sourcePlatformTemplateId: "starter_a" });
    expect(db.templates[0].tenantId).toBe(T1);
    expect(await code(svc.cloneSystemTemplate(admin, "starter_draft", { name: "X" }))).toBe("SYSTEM_TEMPLATE_NOT_FOUND");
    expect(audit.rows.at(-1).row.action).toBe("COMMUNICATION_TEMPLATE_CLONED");
  });
});

describe("preview and test send", () => {
  async function seedWithSalary() {
    const created = await svc.createTemplate(admin, {
      channel: "EMAIL", name: "Offer", locale: "en", editorType: "plain", purpose: "BUSINESS_COMMUNICATION",
      subject: "For {{first_name}}", textBody: "Salary {{pay}} <b>{{first_name}}</b> {{mail}} {{owner}}",
      variables: [firstName, { key: "pay", source: "lead", fieldId: "fd_salary", required: true }, { key: "mail", source: "lead", fieldId: "lead_email" }, { key: "owner", source: "owner", fieldId: "owner_name" }],
    } as any);
    return created!.template.id;
  }

  it("fills values from the scoped, masked lead reader and masks fields the viewer can't read", async () => {
    const id = await seedWithSalary();
    leads.getLeadForTenant.mockResolvedValue({ id: "lead_1", name: "Asha <Rao>", email: null, emailHidden: true, ownerId: "u_owner", ownerName: "Owner O", customFields: { city: "Pune" } });
    const preview = await svc.previewTemplateVersion(viewerNoSalary, id, { sampleLeadId: "lead_1", sampleValues: { pay: "999999" } });
    expect(leads.getLeadForTenant).toHaveBeenCalledWith(viewerNoSalary, "lead_1");
    expect(preview.subject).toBe("For Asha <Rao>");
    expect(preview.text).toBe("Salary ••• <b>Asha <Rao></b> ••• Owner O");
    expect(preview.text).not.toContain("999999");
    expect(preview.masked.sort()).toEqual(["mail", "pay"]);
    expect(preview.html).toBeNull();
  });

  it("an admin who may read the field sees the typed sample value; a missing required value is reported", async () => {
    const id = await seedWithSalary();
    const preview = await svc.previewTemplateVersion(admin, id, { sampleValues: { pay: "50000" } });
    expect(preview.text).toContain("Salary 50000");
    const missing = await svc.previewTemplateVersion(admin, id, {});
    expect(missing.missing).toEqual(["pay"]);
    leads.getLeadForTenant.mockResolvedValue(null);
    expect(await code(svc.previewTemplateVersion(admin, id, { sampleLeadId: "lead_x" }))).toBe("SAMPLE_RECORD_NOT_FOUND");
  });

  it("test send is a stub that sends nothing", async () => {
    const id = await seedWithSalary();
    const before = db.statements.length;
    const error = await svc.testSendTemplateVersion(admin, id).catch((e) => e);
    expect([error.code, error.status]).toEqual(["TEMPLATE_TEST_SEND_UNAVAILABLE", 501]);
    expect(db.statements.slice(before).every((st) => /^select/.test(st.sql))).toBe(true);
  });
});

describe("routes", () => {
  it("strict bodies, opaque ids, 403 for non-admins, 501 for test send", async () => {
    auth.requireTenantAdmin.mockResolvedValue(admin);
    const { POST } = await import("@/app/api/communications/templates/route");
    const extra = await POST(new Request("http://x.test/api/communications/templates", { method: "POST", body: JSON.stringify({ ...createInput(), tenantId: T2 }) }));
    expect(extra.status).toBe(400);
    expect((await extra.json()).errorCode).toBe("INVALID_INPUT");
    const bad = await POST(new Request("http://x.test/api/communications/templates", { method: "POST", body: "{" }));
    expect(bad.status).toBe(400);
    const ok = await POST(new Request("http://x.test/api/communications/templates", { method: "POST", body: JSON.stringify(createInput()) }));
    expect(ok.status).toBe(201);
    expect(ok.headers.get("cache-control")).toBe("no-store");

    const item = await import("@/app/api/communications/templates/[id]/route");
    const notFound = await item.GET(new Request("http://x.test"), { params: Promise.resolve({ id: "../etc" }) });
    expect(notFound.status).toBe(404);

    const testSend = await import("@/app/api/communications/templates/[id]/test-send/route");
    const stub = await testSend.POST(new Request("http://x.test", { method: "POST" }), { params: Promise.resolve({ id: db.templates[0].id }) });
    expect(stub.status).toBe(501);

    auth.requireTenantAdmin.mockRejectedValue(new Error("FORBIDDEN"));
    const forbidden = await POST(new Request("http://x.test/api/communications/templates", { method: "POST", body: JSON.stringify(createInput()) }));
    expect(forbidden.status).toBe(403);
  });

  it("list filter is strict too", async () => {
    auth.requireTenantAdmin.mockResolvedValue(admin);
    const { GET } = await import("@/app/api/communications/templates/route");
    const bad = await GET(new Request("http://x.test/api/communications/templates?view=catalogue&tenantId=x"));
    expect(bad.status).toBe(400);
  });
});

describe("P3 WP-3C: HTML pipeline in the catalogue", () => {
  it("custom HTML is sanitized before it is stored, and refused when nothing allowed is left", async () => {
    const created = await svc.createTemplate(admin, {
      channel: "EMAIL", name: "Raw", locale: "en", editorType: "custom_html", purpose: "MARKETING", subject: "S",
      htmlBody: '<p onclick="steal()">Hi {{first_name}}</p><script>alert(1)</script><a href="{{system.unsubscribe_url}}">U</a> {{system.postal_address}}',
      textBody: "Hi {{first_name}} {{system.unsubscribe_url}} {{system.postal_address}}", variables: [firstName],
    } as any);
    expect(db.templates[0].htmlBody).toBe('<p>Hi {{first_name}}</p><a href="{{system.unsubscribe_url}}">U</a> {{system.postal_address}}');
    expect(created?.template.sendBlockers).toEqual([]);
    expect(created?.warnings.map((warning: { code: string }) => warning.code)).toContain("HTML_SANITIZED");
    const error = await svc.createTemplate(admin, { channel: "EMAIL", name: "Empty", locale: "en", editorType: "custom_html", purpose: "TRANSACTIONAL", subject: "S", htmlBody: "<script>x</script>", textBody: "x", variables: [] } as any).catch((e) => e);
    expect(error.code).toBe("TEMPLATE_CONTENT_INVALID");
    expect(error.issues.map((issue: { code: string }) => issue.code)).toContain("HTML_EMPTY_AFTER_SANITIZE");
  });

  it("a draft edit re-renders and keeps the sanitizer version", async () => {
    const created = await svc.createTemplate(admin, createInput() as any);
    const { channel: _c, name: _n, locale: _l, ...content } = createInput();
    const nextDesign = { ...design, blocks: [{ type: "heading", id: "h", level: 1, content: [{ type: "text", text: "New title" }] }, footer] };
    await svc.updateDraftVersion(admin, created!.template.id, { ...content, designJson: nextDesign, expectedContentHash: db.templates[0].contentHash } as any);
    expect(db.templates[0].htmlBody).toContain("New title");
    expect(db.templates[0].textBody).toContain("New title");
    expect(db.templates[0].sanitizerVersion).toBe("email-html-1+sanitize-html@2.18.2");
  });

  it("previews return the sandboxed HTML document, the link plan and the checks", async () => {
    const created = await svc.createTemplate(admin, createInput() as any);
    leads.getLeadForTenant.mockResolvedValue({ id: "lead_1", name: "Asha <Rao>", nameHidden: false });
    const preview: any = await svc.previewTemplateVersion(admin, created!.template.id, { sampleLeadId: "lead_1" });
    expect(preview.htmlAvailable).toBe(true);
    expect(preview.html).toContain("Content-Security-Policy");
    expect(preview.html).toContain("Hi Asha &lt;Rao&gt;");
    expect(preview.html).not.toMatch(/\shref=/);
    expect(preview.links.links.map((link: { decision: string }) => link.decision)).toEqual(["SYSTEM_LINK", "SYSTEM_LINK"]);
    expect(preview.checks.issues).toEqual([]);
    const live: any = await svc.previewTemplateContent(admin, { content: { ...createInput(), channel: undefined, name: undefined, locale: undefined } as any, channel: "EMAIL", loadImages: true });
    expect(live.html).toContain("img-src https:");
    expect(live.htmlHash).toMatch(/^[0-9a-f]{64}$/);
    expect(live.sanitizerVersion).toBe("email-html-1+sanitize-html@2.18.2");
  });

  it("a block version saved before WP-3C previews by rendering on the fly, but can't be submitted or approved", async () => {
    await svc.createTemplate(admin, createInput() as any);
    Object.assign(db.templates[0], { htmlBody: null, sanitizerVersion: null });
    const id = db.templates[0].id;
    const preview: any = await svc.previewTemplateVersion(admin, id, {});
    expect(preview.html).toContain("Hi there");
    expect(preview.note).toMatch(/saved before HTML rendering existed/);
    const error = await svc.assertTemplateVersionApprovable(admin, id).catch((e) => e);
    expect([error.code, error.status]).toEqual(["TEMPLATE_HTML_NOT_READY", 409]);
    expect(error.issues).toEqual([{ code: "TEMPLATE_HTML_NOT_RENDERED", location: "htmlBody" }]);
    expect(await code(svc.assertTemplateVersionApprovable(adminT2, id))).toBe("TEMPLATE_NOT_FOUND");
  });

  it("rendered and plain-text versions are approvable", async () => {
    const created = await svc.createTemplate(admin, createInput() as any);
    await expect(svc.assertTemplateVersionApprovable(admin, created!.template.id)).resolves.toBeUndefined();
    const plain = await svc.createTemplate(admin, { channel: "EMAIL", name: "Plain", locale: "en", editorType: "plain", purpose: "TRANSACTIONAL", subject: "S", textBody: "Hello", variables: [] } as any);
    await expect(svc.assertTemplateVersionApprovable(admin, plain!.template.id)).resolves.toBeUndefined();
  });
});

describe("P3 WP-3C: approval route refuses versions without rendered HTML", () => {
  it("submit/approve need stored HTML; reject is always allowed; plain text is unaffected", async () => {
    auth.requireTenantAdmin.mockResolvedValue(admin);
    legacyApproval.setTemplateApprovalStatusForTenant.mockClear();
    const route = await import("@/app/api/communications/templates/[id]/approval/route");
    await svc.createTemplate(admin, createInput() as any);
    const id = db.templates[0].id;
    const call = (status: string, target = id) => route.POST(new Request("http://x.test", { method: "POST", body: JSON.stringify({ status }) }), { params: Promise.resolve({ id: target }) });

    expect((await call("PENDING_APPROVAL")).status).toBe(200);
    Object.assign(db.templates[0], { htmlBody: null });
    const refused = await call("APPROVED");
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ errorCode: "TEMPLATE_HTML_NOT_READY", issues: [{ code: "TEMPLATE_HTML_NOT_RENDERED", location: "htmlBody" }] });
    expect((await call("PENDING_APPROVAL")).status).toBe(409);
    expect((await call("REJECTED")).status).toBe(200);
    expect((await call("APPROVED", "missing_id")).status).toBe(404);
    expect(legacyApproval.setTemplateApprovalStatusForTenant.mock.calls.map((args) => args[2])).toEqual(["PENDING_APPROVAL", "REJECTED"]);
  });
});

describe("rename (TB-22, owner 21 Dec 2026, migration 0207)", () => {
  it("renames every version of the template, approved ones included, and audits it", async () => {
    const created = await svc.createTemplate(admin, createInput("Welcome") as any);
    db.templates[0].approvalStatus = "APPROVED";
    await svc.createTemplateVersion(admin, created!.template.id, createInput("Welcome") as any);
    expect(db.templates.filter((r) => r.name === "Welcome")).toHaveLength(2);
    audit.rows = [];
    expect(await svc.renameTemplate(admin, created!.template.id, { name: "  Welcome series " })).toEqual({ name: "Welcome series", changedVersions: 2 });
    expect(db.templates.map((r) => r.name)).toEqual(["Welcome series", "Welcome series"]);
    expect(db.templates.map((r) => r.approvalStatus)).toEqual(["APPROVED", "DRAFT"]);
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(audit.rows[0].row)).toContain("COMMUNICATION_TEMPLATE_RENAMED");
    // Both families are locked before the check.
    expect(db.statements.filter((st) => /pg_advisory_xact_lock/.test(st.sql)).length).toBeGreaterThanOrEqual(2);
  });

  it("refuses a name another template has (any letter case); a case-only change is fine; same name is a no-op", async () => {
    const a = await svc.createTemplate(admin, createInput("Welcome") as any);
    await svc.createTemplate(admin, createInput("Promo") as any);
    expect(await code(svc.renameTemplate(admin, a!.template.id, { name: "PROMO" }))).toBe("TEMPLATE_NAME_TAKEN");
    expect(await svc.renameTemplate(admin, a!.template.id, { name: "WELCOME" })).toEqual({ name: "WELCOME", changedVersions: 1 });
    expect(await svc.renameTemplate(admin, a!.template.id, { name: "WELCOME" })).toEqual({ name: "WELCOME", changedVersions: 0 });
  });

  it("only admins, only their own workspace", async () => {
    const a = await svc.createTemplate(admin, createInput("Welcome") as any);
    expect(await code(svc.renameTemplate({ id: "u", tenantId: T1, isTenantAdmin: false }, a!.template.id, { name: "X" }))).toBe("FORBIDDEN");
    expect(await code(svc.renameTemplate(adminT2, a!.template.id, { name: "X" }))).toBe("TEMPLATE_NOT_FOUND");
    expect(db.templates[0].name).toBe("Welcome");
  });

  it("maps the database's rename-only refusal to 409", async () => {
    const source = (await import("node:fs")).readFileSync("src/lib/server/communication-template-catalogue.ts", "utf8");
    expect(source).toContain('message.includes("COMM_TEMPLATE_RENAME_ONLY")');
    const migration = (await import("node:fs")).readFileSync("migrations/0207_comm_template_rename.sql", "utf8");
    expect(migration).toContain("(to_jsonb(new) - 'name' - 'updatedAt' - 'contentHash') is distinct from (to_jsonb(old) - 'name' - 'updatedAt' - 'contentHash')");
    expect(migration).not.toMatch(/\bnew\."name", new\."locale"/); // name left out of the frozen identity tuple
  });
});
