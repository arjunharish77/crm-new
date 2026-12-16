import { beforeEach, describe, expect, it, vi } from "vitest";

// Record email composer (piece 2): the /api/communications/compose/email routes. Auth and record access,
// Do not Email / no address refused up front, another workspace's template, marketing templates, the
// sender on each route, LEGACY (text through the legacy queue) vs COMM_SERVICE (sanitized HTML + text,
// or a designed template by id, through the send intent as the person), and approval.

const auth = vi.hoisted(() => ({ requireInternalUser: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn(async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({ query: vi.fn() })) }));

const contacts = vi.hoisted(() => ({ getRecordContactAddresses: vi.fn(), recipientMatchesRecord: vi.fn() }));
vi.mock("@/lib/server/record-contacts", () => contacts);

const comms = vi.hoisted(() => ({
  queueCommunicationForTenant: vi.fn(),
  isSuppressed: vi.fn(),
  expandSnippetsForTenant: vi.fn(async (_tenantId: string, text: string) => text.replace("{{snippet:sign}}", "Regards, Admissions")),
}));
vi.mock("@/lib/server/communications", () => comms);

const prefs = vi.hoisted(() => ({ legacyPreferenceBlock: vi.fn() }));
vi.mock("@/lib/server/comm-preferences", () => prefs);

const intent = vi.hoisted(() => {
  class SendIntentError extends Error {
    readonly status: number;
    constructor(readonly code: string, readonly refused?: unknown) {
      super(code);
      this.status = code === "FEATURE_DISABLED" ? 403 : 409;
    }
  }
  return { SendIntentError, createSendIntent: vi.fn(), templateVariableValuesForRecord: vi.fn() };
});
vi.mock("@/lib/server/comm-send-intent", () => intent);

const privileged = vi.hoisted(() => ({ createPrivilegedActionRequest: vi.fn(async () => ({ id: "request-1" })) }));
vi.mock("@/lib/server/privileged-actions", () => privileged);

const senders = vi.hoisted(() => {
  class SenderServiceError extends Error {
    constructor(readonly code: string) {
      super(code);
    }
  }
  return { SenderServiceError, SENDER_ERROR_MESSAGES: { FORBIDDEN: "Email senders aren't on for this workspace." }, listAvailableSenders: vi.fn() };
});
vi.mock("@/lib/server/comm-senders", () => senders);

const users = vi.hoisted(() => ({ getCurrentUserById: vi.fn() }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => users);
const crm = vi.hoisted(() => ({ createAuditLog: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/crm", () => crm);

import { GET, POST } from "@/app/api/communications/compose/email/route";
import { executeApprovedManualEmail, ManualEmailError } from "@/lib/server/manual-email";
import { GET as TEMPLATE } from "@/app/api/communications/compose/email/template/route";
import { POST as PREVIEW } from "@/app/api/communications/compose/email/preview/route";

type TemplateFixture = Record<string, unknown> & { id: string; tenantId: string };
const state: { route: string; approval: boolean; templates: TemplateFixture[] } = { route: "LEGACY", approval: false, templates: [] };

const rep = { id: "rep-1", tenantId: "tenant-1", isTenantAdmin: false, role: { permissions: { modules: { leads: "full" } } }, permissionTemplates: [] };
const admin = { ...rep, id: "admin-1", isTenantAdmin: true };

const template = (over: Partial<TemplateFixture>): TemplateFixture => ({
  id: "tpl_plain", tenantId: "tenant-1", name: "Follow up", locale: "en", version: 1, channel: "EMAIL", isActive: true, purpose: "BUSINESS_COMMUNICATION",
  editorType: "plain", approvalStatus: "APPROVED", subject: "Hello {{lead_name}}", body: "Hi {{lead_name}},\n\nThanks.", textBody: "Hi {{lead_name}},\n\nThanks.",
  htmlBody: null, designJson: null, sanitizerVersion: null, variableSchema: [{ key: "lead_name", source: "lead", fieldId: "lead_name", required: false }], tokenDefaults: {},
  ...over,
});
const DESIGNED = template({ id: "tpl_designed", name: "Brochure", editorType: "blocks", htmlBody: "<!DOCTYPE html><html><body><p>Designed {{lead_name}}</p></body></html>", designJson: { schemaVersion: 1, type: "email", blocks: [] } });

const docBody = {
  type: "doc",
  content: [
    { type: "paragraph", content: [{ type: "text", text: "Hello " }, { type: "text", text: "Asha", marks: [{ type: "bold" }] }] },
    { type: "paragraph", content: [{ type: "text", text: "<script>alert(1)</script>" }] },
    { type: "paragraph", content: [{ type: "text", text: "{{snippet:sign}}" }] },
  ],
};
const sendBody = (over: Record<string, unknown> = {}) => ({ entityType: "LEAD", entityId: "lead-1", subject: "Your visit", body: docBody, ...over });
const post = (handler: (request: Request) => Promise<Response>, body: unknown, path = "compose/email") =>
  handler(new Request(`http://localhost/api/communications/${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
const get = (handler: (request: Request) => Promise<Response>, query: string, path = "compose/email") => handler(new Request(`http://localhost/api/communications/${path}?${query}`));

beforeEach(() => {
  state.route = "LEGACY";
  state.approval = false;
  state.templates = [template({}), DESIGNED, template({ id: "tpl_mkt", name: "Newsletter", purpose: "MARKETING" }), template({ id: "tpl_other", tenantId: "tenant-2", name: "Theirs" })];
  auth.requireInternalUser.mockReset().mockResolvedValue(rep);
  db.queryOne.mockReset().mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("communication email route")) return { state: state.route };
    if (sql.includes("approvalRequiredForExternalSends")) return { approvalRequiredForExternalSends: state.approval };
    if (sql.includes("requireTemplateApproval")) return null;
    if (sql.includes('"CommunicationTemplate"')) return state.templates.find((row) => row.tenantId === params[0] && row.id === params[1]) ?? null;
    if (sql.includes('"SenderIdentity"')) return { name: "Admissions", address: "admissions@school.example" };
    return null;
  });
  db.query.mockReset().mockImplementation(async (sql: string, params: unknown[] = []) => (sql.includes('"CommunicationTemplate"') ? state.templates.filter((row) => row.tenantId === params[0]) : []));
  contacts.getRecordContactAddresses.mockReset().mockResolvedValue({ emails: ["asha@example.org"], phones: [] });
  comms.queueCommunicationForTenant.mockReset().mockResolvedValue({ id: "outbox-1", status: "QUEUED" });
  comms.isSuppressed.mockReset().mockResolvedValue(false);
  prefs.legacyPreferenceBlock.mockReset().mockResolvedValue(null);
  intent.createSendIntent.mockReset().mockResolvedValue({ status: 202, entryPoint: "INDIVIDUAL", messages: [{ index: 0, messageRef: "msg-1", duplicate: false }], refused: [] });
  intent.templateVariableValuesForRecord.mockReset().mockResolvedValue({ lead_name: { state: "value", value: "Asha" } });
  privileged.createPrivilegedActionRequest.mockClear();
  senders.listAvailableSenders.mockReset().mockResolvedValue({
    senders: [{ id: "snd_team", kind: "SHARED", name: "Admissions", address: "team@school.example", replyTo: null, categories: ["BUSINESS_COMMUNICATION"] },
      { id: "snd_mkt", kind: "SHARED", name: "News", address: "news@school.example", replyTo: null, categories: ["MARKETING"] }],
    defaults: { BUSINESS_COMMUNICATION: "snd_team", MARKETING: "snd_mkt", TRANSACTIONAL: null },
  });
});

describe("auth and record access", () => {
  it("signed-out and partner users are refused", async () => {
    auth.requireInternalUser.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await post(POST, sendBody())).status).toBe(401);
    auth.requireInternalUser.mockRejectedValueOnce(new Error("FORBIDDEN"));
    expect((await get(GET, "entityType=LEAD&entityId=lead-1")).status).toBe(403);
    expect(comms.queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  it("a record the person can't open is 404; a body with extra fields (recipient, html, tenant) is refused", async () => {
    contacts.getRecordContactAddresses.mockRejectedValueOnce(new Error("RECORD_NOT_FOUND"));
    expect((await post(POST, sendBody())).status).toBe(404);
    for (const extra of [{ recipient: "other@example.org" }, { html: "<p>x</p>" }, { tenantId: "tenant-2" }, { category: "MARKETING" }]) {
      const response = await post(POST, sendBody(extra));
      expect(response.status, JSON.stringify(extra)).toBe(400);
    }
    expect(comms.queueCommunicationForTenant).not.toHaveBeenCalled();
    expect(intent.createSendIntent).not.toHaveBeenCalled();
  });

  it("the email goes to the record's own address only (none visible: refused)", async () => {
    contacts.getRecordContactAddresses.mockResolvedValueOnce({ emails: [], phones: [] });
    const response = await post(POST, sendBody());
    expect(response.status).toBe(409);
    expect((await response.json()).errorCode).toBe("NO_EMAIL");
  });
});

describe("Do not Email and suppression", () => {
  it("Do not Email is refused before anything is written, on both routes", async () => {
    prefs.legacyPreferenceBlock.mockResolvedValue("DO_NOT_EMAIL");
    for (const route of ["LEGACY", "SES"]) {
      state.route = route;
      const response = await post(POST, sendBody());
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ code: "USER_MESSAGE", errorCode: "DO_NOT_EMAIL", message: "This person is marked Do not Email." });
    }
    expect(prefs.legacyPreferenceBlock).toHaveBeenCalledWith("tenant-1", "EMAIL", "asha@example.org", "MANUAL", { entityType: "LEAD", entityId: "lead-1" });
    expect(comms.queueCommunicationForTenant).not.toHaveBeenCalled();
    expect(intent.createSendIntent).not.toHaveBeenCalled();
  });

  it("a suppressed address is refused", async () => {
    comms.isSuppressed.mockResolvedValueOnce(true);
    expect((await (await post(POST, sendBody())).json()).errorCode).toBe("SUPPRESSED");
  });

  it("the composer context says why the record can't be emailed", async () => {
    prefs.legacyPreferenceBlock.mockResolvedValueOnce("DO_NOT_EMAIL");
    const context = await (await get(GET, "entityType=lead&entityId=lead-1")).json();
    expect(context.blocked).toEqual({ code: "DO_NOT_EMAIL", message: "This person is marked Do not Email." });
    contacts.getRecordContactAddresses.mockResolvedValueOnce({ emails: [], phones: [] });
    const none = await (await get(GET, "entityType=LEAD&entityId=lead-1")).json();
    expect(none).toMatchObject({ recipient: null, blocked: { code: "NO_EMAIL" } });
  });
});

describe("LEGACY route", () => {
  it("sends the derived plain text through the legacy queue as a MANUAL message (snippets expanded, HTML never)", async () => {
    const response = await post(POST, sendBody());
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "QUEUED", route: "LEGACY", messageRef: "outbox-1" });
    expect(intent.createSendIntent).not.toHaveBeenCalled();
    const [, input] = comms.queueCommunicationForTenant.mock.calls[0];
    expect(input).toMatchObject({ channel: "EMAIL", recipient: "asha@example.org", subject: "Your visit", sourceType: "MANUAL", sourceId: "lead-1", entityType: "LEAD", entityId: "lead-1" });
    expect(input.body).toBe("Hello Asha\n\n<script>alert(1)</script>\n\nRegards, Admissions");
    expect(input).not.toHaveProperty("html");
    expect(input).not.toHaveProperty("senderIdentityId");
  });

  it("a chosen sender or a designed template is refused (the connector has neither)", async () => {
    expect((await (await post(POST, sendBody({ senderId: "snd_team" }))).json()).errorCode).toBe("SENDER_NOT_SUPPORTED");
    expect((await (await post(POST, { entityType: "LEAD", entityId: "lead-1", templateId: "tpl_designed" })).json()).errorCode).toBe("TEMPLATE_NOT_ALLOWED");
    expect(comms.queueCommunicationForTenant).not.toHaveBeenCalled();
  });

  it("context: the workspace's default sender, editable templates only, plain-text note", async () => {
    const context = await (await get(GET, "entityType=LEAD&entityId=lead-1")).json();
    expect(context).toMatchObject({ recipient: "asha@example.org", blocked: null, route: "LEGACY", html: false, approvalRequired: false });
    expect(context.from).toEqual({ mode: "WORKSPACE_DEFAULT", name: "Admissions", address: "admissions@school.example" });
    expect(context.templates.map((row: { id: string }) => row.id)).toEqual(["tpl_plain"]);
    expect(senders.listAvailableSenders).not.toHaveBeenCalled();
  });
});

describe("COMM_SERVICE route", () => {
  beforeEach(() => { state.route = "SES"; });

  it("sends sanitized HTML + derived text through the send intent as the person (INDIVIDUAL, business email, MANUAL purpose)", async () => {
    const response = await post(POST, sendBody({ senderId: "snd_team" }));
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "QUEUED", route: "COMM_SERVICE", messageRef: "msg-1" });
    expect(comms.queueCommunicationForTenant).not.toHaveBeenCalled();
    const [entryPoint, actor, body, , options] = intent.createSendIntent.mock.calls[0];
    expect(entryPoint).toBe("INDIVIDUAL");
    expect(actor).toEqual({ kind: "USER", user: rep });
    expect(options).toEqual({ composerHtml: true });
    expect(body).toMatchObject({
      category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", senderId: "snd_team", subject: "Your visit",
      recipients: [{ to: "asha@example.org", record: { entityType: "LEAD", entityId: "lead-1" } }],
    });
    expect(body.html).toContain("<strong>Asha</strong>");
    expect(body.html).not.toMatch(/<script/i);
    expect(body.html).toContain("&lt;script&gt;");
    expect(body.text).toContain("Regards, Admissions");
    expect(body).not.toHaveProperty("templateId");
  });

  it("a designed business template goes by id, exactly as designed", async () => {
    const response = await post(POST, { entityType: "OPPORTUNITY", entityId: "opp-1", templateId: "tpl_designed" });
    expect(response.status).toBe(202);
    const [, , body, , options] = intent.createSendIntent.mock.calls[0];
    expect(body).toEqual({ category: "BUSINESS_COMMUNICATION", purposeKey: "business_updates", recipients: [{ to: "asha@example.org", record: { entityType: "OPPORTUNITY", entityId: "opp-1" } }], templateId: "tpl_designed" });
    expect(options).toEqual({ composerHtml: false });
  });

  it("another workspace's template is not found; a marketing template is not allowed; a simple template must be loaded into the editor", async () => {
    expect((await post(POST, { entityType: "LEAD", entityId: "lead-1", templateId: "tpl_other" })).status).toBe(404);
    expect((await (await post(POST, { entityType: "LEAD", entityId: "lead-1", templateId: "tpl_mkt" })).json()).errorCode).toBe("TEMPLATE_NOT_ALLOWED");
    expect((await (await post(POST, { entityType: "LEAD", entityId: "lead-1", templateId: "tpl_plain" })).json()).errorCode).toBe("TEMPLATE_IS_EDITABLE");
    expect((await post(POST, { entityType: "LEAD", entityId: "lead-1", templateId: "tpl_designed", subject: "x" })).status).toBe(400);
    expect(intent.createSendIntent).not.toHaveBeenCalled();
  });

  it("a sender the person may not use (or another workspace's) is refused by the intent's resolver, with a clear message", async () => {
    intent.createSendIntent.mockRejectedValueOnce(new intent.SendIntentError("SENDER_NOT_FOUND"));
    const response = await post(POST, sendBody({ senderId: "snd_of_tenant_2" }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ errorCode: "SENDER_NOT_FOUND", message: "That sender isn't available. Choose another one." });
    expect(intent.createSendIntent.mock.calls[0][2].senderId).toBe("snd_of_tenant_2");
  });

  it("the COMMUNICATIONS_EMAIL gate and credits are the intent's refusals, passed through", async () => {
    intent.createSendIntent.mockRejectedValueOnce(new intent.SendIntentError("FEATURE_DISABLED"));
    expect(await (await post(POST, sendBody())).json()).toMatchObject({ errorCode: "FEATURE_DISABLED", message: "Email through Unnatify isn't turned on for this workspace." });
    intent.createSendIntent.mockRejectedValueOnce(new intent.SendIntentError("INSUFFICIENT_CREDITS"));
    expect(await (await post(POST, sendBody())).json()).toMatchObject({ errorCode: "INSUFFICIENT_CREDITS", message: "Not enough email credits." });
  });

  it("context: only this person's business senders with the default preselected, and one-to-one templates (never marketing, never another workspace's)", async () => {
    const context = await (await get(GET, "entityType=LEAD&entityId=lead-1")).json();
    expect(context).toMatchObject({ route: "COMM_SERVICE", html: true });
    expect(context.from).toEqual({ mode: "PICK", senders: [{ id: "snd_team", name: "Admissions", address: "team@school.example" }], defaultSenderId: "snd_team" });
    expect(context.templates.map((row: { id: string; kind: string }) => [row.id, row.kind])).toEqual([["tpl_designed", "DESIGNED"], ["tpl_plain", "EDITABLE"]]);
  });

  it("context: senders turned off for the workspace says so instead of failing", async () => {
    senders.listAvailableSenders.mockRejectedValueOnce(new senders.SenderServiceError("FORBIDDEN"));
    const context = await (await get(GET, "entityType=LEAD&entityId=lead-1")).json();
    expect(context.from).toEqual({ mode: "UNAVAILABLE", message: "Email senders aren't on for this workspace." });
  });
});

describe("approval", () => {
  it("a non-admin's email waits for approval when the workspace requires it; nothing is sent", async () => {
    state.approval = true;
    const response = await post(POST, sendBody());
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "PENDING_APPROVAL", requestId: "request-1" });
    const [, request] = privileged.createPrivilegedActionRequest.mock.calls[0] as unknown as [unknown, { actionType: string; payload: Record<string, unknown> }];
    expect(request.actionType).toBe("AI_EXTERNAL_SEND");
    expect(request.payload).toMatchObject({ kind: "RICH_EMAIL", source: "MANUAL", entityType: "LEAD", entityId: "lead-1", recipient: "asha@example.org", subject: "Your visit" });
    expect(String(request.payload.body)).toContain("Hello Asha");
    // The document stored for the approver is the one composed (snippets expanded); it is composed and sanitized again on approval.
    expect(JSON.stringify(request.payload.doc)).toContain("Regards, Admissions");
    expect(JSON.stringify(request.payload.doc)).not.toContain("{{snippet");
    expect(comms.queueCommunicationForTenant).not.toHaveBeenCalled();
    expect(intent.createSendIntent).not.toHaveBeenCalled();
  });

  it("on the legacy route, what it can't send is refused before an approval is requested", async () => {
    state.approval = true;
    expect((await (await post(POST, sendBody({ senderId: "snd_team" }))).json()).errorCode).toBe("SENDER_NOT_SUPPORTED");
    expect(privileged.createPrivilegedActionRequest).not.toHaveBeenCalled();
  });

  it("a workspace admin sends directly", async () => {
    state.approval = true;
    auth.requireInternalUser.mockResolvedValue(admin);
    expect((await (await post(POST, sendBody())).json()).status).toBe("QUEUED");
    expect(privileged.createPrivilegedActionRequest).not.toHaveBeenCalled();
  });
});

describe("template and preview endpoints", () => {
  it("a simple template comes back with the record's values filled in by the server, editable", async () => {
    const rendered = await (await get(TEMPLATE, "entityType=LEAD&entityId=lead-1&templateId=tpl_plain", "compose/email/template")).json();
    expect(rendered).toMatchObject({ kind: "EDITABLE", templateId: "tpl_plain", subject: "Hello Asha", unfilled: [] });
    expect(rendered.body.content[0]).toEqual({ type: "paragraph", content: [{ type: "text", text: "Hi Asha," }] });
    expect(intent.templateVariableValuesForRecord).toHaveBeenCalledWith(expect.anything(), "tenant-1", { entityType: "LEAD", entityId: "lead-1" }, { kind: "USER", user: expect.objectContaining({ id: "rep-1" }) }, expect.any(Array));
  });

  it("a designed template comes back as a read-only, inert preview", async () => {
    state.route = "SES";
    const rendered = await (await get(TEMPLATE, "entityType=LEAD&entityId=lead-1&templateId=tpl_designed", "compose/email/template")).json();
    expect(rendered.kind).toBe("DESIGNED");
    expect(rendered.previewHtml).toContain("Designed Asha");
    expect(rendered.previewHtml).toContain("Content-Security-Policy");
  });

  it("another workspace's or a marketing template can't be rendered", async () => {
    expect((await get(TEMPLATE, "entityType=LEAD&entityId=lead-1&templateId=tpl_other", "compose/email/template")).status).toBe(404);
    expect((await get(TEMPLATE, "entityType=LEAD&entityId=lead-1&templateId=tpl_mkt", "compose/email/template")).status).toBe(409);
  });

  it("preview: the HTML document on the Communications route, the plain text on the legacy route", async () => {
    const legacy = await (await post(PREVIEW, sendBody(), "compose/email/preview")).json();
    expect(legacy).toMatchObject({ route: "LEGACY", previewHtml: null, subject: "Your visit" });
    expect(legacy.text).toContain("Regards, Admissions");
    state.route = "SES";
    const comm = await (await post(PREVIEW, sendBody(), "compose/email/preview")).json();
    expect(comm.previewHtml).toContain("<strong>Asha</strong>");
    expect(comms.queueCommunicationForTenant).not.toHaveBeenCalled();
    expect(intent.createSendIntent).not.toHaveBeenCalled();
  });
});

describe("approved email (AI_EXTERNAL_SEND, kind RICH_EMAIL)", () => {
  // The stored document is the one the person sent, snippets already expanded.
  const expanded = { type: "doc", content: [...docBody.content.slice(0, 2), { type: "paragraph", content: [{ type: "text", text: "Regards, Admissions" }] }] };
  const payload = { kind: "RICH_EMAIL", source: "MANUAL", channel: "EMAIL", entityType: "LEAD", entityId: "lead-1", recipient: "asha@example.org", subject: "Your visit", body: "Hello Asha", doc: expanded };

  it("is sent as the requester, re-read from the database, composed and checked again", async () => {
    users.getCurrentUserById.mockResolvedValueOnce({ ...rep, status: "ACTIVE", deletedAt: null });
    const outcome = await executeApprovedManualEmail({ id: "rep-1", tenantId: "tenant-1" }, payload);
    expect(outcome).toEqual({ status: "QUEUED", route: "LEGACY", messageRef: "outbox-1" });
    expect(comms.queueCommunicationForTenant.mock.calls[0][0]).toMatchObject({ id: "rep-1" });
    expect(prefs.legacyPreferenceBlock).toHaveBeenCalled();
    expect(crm.createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ id: "rep-1" }), "SEND", "MANUAL_COMMUNICATION", "lead-1", null, expect.objectContaining({ approved: true }), null);
  });

  it("refuses when the requester left, the record's address changed, or Do not Email was set meanwhile", async () => {
    users.getCurrentUserById.mockResolvedValueOnce({ ...rep, status: "DISABLED" });
    await expect(executeApprovedManualEmail({ id: "rep-1", tenantId: "tenant-1" }, payload)).rejects.toMatchObject({ code: "APPROVAL_REQUESTER_INVALID" });
    users.getCurrentUserById.mockResolvedValueOnce({ ...rep, status: "ACTIVE" });
    contacts.getRecordContactAddresses.mockResolvedValueOnce({ emails: ["new@example.org"], phones: [] });
    await expect(executeApprovedManualEmail({ id: "rep-1", tenantId: "tenant-1" }, payload)).rejects.toBeInstanceOf(ManualEmailError);
    users.getCurrentUserById.mockResolvedValueOnce({ ...rep, status: "ACTIVE" });
    prefs.legacyPreferenceBlock.mockResolvedValueOnce("DO_NOT_EMAIL");
    await expect(executeApprovedManualEmail({ id: "rep-1", tenantId: "tenant-1" }, payload)).rejects.toMatchObject({ code: "DO_NOT_EMAIL" });
    expect(comms.queueCommunicationForTenant).not.toHaveBeenCalled();
  });
});
