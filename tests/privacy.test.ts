import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
const keepMocks = vi.hoisted(() => ({ keepDoNotContact: vi.fn().mockResolvedValue(0) }));
const storageMocks = vi.hoisted(() => ({
  writePrivateFile: vi.fn().mockResolvedValue({ storageKey: "privacy-exports/tenant-a/req-1/file.json", bucket: "privacy-exports", driver: "local", byteSize: 42, checksum: "abc", contentType: "application/json" }),
  readPrivateFile: vi.fn().mockResolvedValue(Buffer.from("{}")),
  deletePrivateFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/crm", () => crmMocks);
vi.mock("@/lib/server/privacy-do-not-contact", () => keepMocks);
vi.mock("@/lib/storage/file-storage", () => storageMocks);
// What portals hold about somebody is checked with a real database (scripts/portals-smoke.ts).
vi.mock("@/lib/server/portals/erase", () => ({ portalDataAbout: vi.fn(async () => null), erasePortalPerson: vi.fn(async () => ({ accounts: 0, submissions: 0, storedFiles: [] })) }));

import {
  createPrivacyRequestForContact,
  runPrivacyExportForLead,
  runPrivacyDeleteForLead,
  getPrivacyRequestDownload,
} from "@/lib/repositories/privacy-postgres";

const user = { id: "user-1", tenantId: "tenant-a" };

function leadRow(overrides: Record<string, unknown> = {}) {
  return { id: "lead-1", tenantId: "tenant-a", name: "Jane Doe", email: "jane@x.com", phone: "5551234567", ...overrides };
}

describe("createPrivacyRequestForContact", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(0);
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  });

  it("throws CONTACT_EMAIL_REQUIRED when no email is given", async () => {
    await expect(createPrivacyRequestForContact(user, { type: "EXPORT" })).rejects.toThrow("CONTACT_EMAIL_REQUIRED");
  });

  const inLists = (...leads: Record<string, unknown>[]) => dbMocks.query.mockImplementation((sql: string) => Promise.resolve(sql.includes("with recursive found") ? leads : []));
  const touched = () => dbMocks.execute.mock.calls.length;

  it("throws NO_MATCHING_RECORD when no lead matches the email", async () => {
    await expect(createPrivacyRequestForContact(user, { contactEmail: "nobody@x.com", type: "EXPORT" })).rejects.toThrow("NO_MATCHING_RECORD");
  });

  it("looks the leads up by the email in small letters, without spaces around it, in this workspace only", async () => {
    inLists(leadRow());
    dbMocks.queryOne.mockResolvedValue({ id: "req-1", status: "PROCESSING" });
    await createPrivacyRequestForContact(user, { contactEmail: " JANE@X.COM " });
    expect(dbMocks.query.mock.calls[0][1]).toEqual(["tenant-a", "jane@x.com"]);
  });

  it("puts every lead with the email into one export", async () => {
    storageMocks.writePrivateFile.mockClear();
    inLists(leadRow(), leadRow({ id: "lead-2" }));
    dbMocks.queryOne.mockResolvedValue({ id: "req-1", status: "PROCESSING" });
    await createPrivacyRequestForContact(user, { contactEmail: "jane@x.com" });
    expect(storageMocks.writePrivateFile).toHaveBeenCalledTimes(1);
    const file = JSON.parse(storageMocks.writePrivateFile.mock.calls[0][1].toString());
    expect(file.leads.map((bundle: any) => bundle.lead.id)).toEqual(["lead-1", "lead-2"]);
  });

  it.each([undefined, [], "lead-1", [null]])("refuses a deletion without the leads the person confirmed (%j)", async (leadIds) => {
    inLists(leadRow());
    await expect(createPrivacyRequestForContact(user, { contactEmail: "jane@x.com", type: "DELETE", leadIds })).rejects.toThrow("PRIVACY_LEADS_NOT_CONFIRMED");
    expect(touched()).toBe(0);
  });

  it.each([[["lead-1"]], [["lead-1", "lead-2", "lead-3"]], [["lead-1", "lead-3"]]])("deletes nothing when the leads aren't the confirmed ones any more (%j)", async (leadIds) => {
    inLists(leadRow(), leadRow({ id: "lead-2" }));
    await expect(createPrivacyRequestForContact(user, { contactEmail: "jane@x.com", type: "DELETE", leadIds })).rejects.toThrow("PRIVACY_LEADS_CHANGED");
    expect(touched()).toBe(0);
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
  });

  it("refuses a deletion while impersonating before it reads anything", async () => {
    await expect(createPrivacyRequestForContact({ ...user, isImpersonating: true }, { contactEmail: "jane@x.com", type: "DELETE", leadIds: ["lead-1"] })).rejects.toThrow("IMPERSONATION_BLOCKED:privacy_delete");
    expect(dbMocks.query).not.toHaveBeenCalled();
  });

  it("refuses an address that is on too many leads to be one person's", async () => {
    inLists(...Array.from({ length: 101 }, (_, index) => leadRow({ id: `lead-${index}` })));
    await expect(createPrivacyRequestForContact(user, { contactEmail: "none@x.com", type: "EXPORT" })).rejects.toThrow("PRIVACY_TOO_MANY_LEADS");
  });

  it("goes on with the other leads when one fails, and says which", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    inLists(leadRow(), leadRow({ id: "lead-2" }));
    dbMocks.queryOne.mockImplementation((sql: string, values: unknown[]) => Promise.resolve(sql.includes('from "Lead"') ? leadRow({ id: values[1] }) : { id: `req-${values[3]}` }));
    dbMocks.execute.mockImplementation((sql: string, values: unknown[]) => (sql.includes('delete from "Task"') && values[1] === "lead-1" ? Promise.reject(new Error("connection lost")) : Promise.resolve(0)));
    const result = await createPrivacyRequestForContact(user, { contactEmail: "jane@x.com", type: "DELETE", leadIds: ["lead-2", "lead-1"] });
    expect(result.status).toBe("PARTIAL");
    expect(result.leads.map((lead) => [lead.id, lead.status])).toEqual([["lead-1", "FAILED"], ["lead-2", "COMPLETED"]]);
    logged.mockRestore();
  });
});

describe("runPrivacyExportForLead", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(0);
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
    storageMocks.writePrivateFile.mockClear();
  });

  it("throws LEAD_NOT_FOUND when the lead doesn't exist for this tenant", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(runPrivacyExportForLead(user, "missing")).rejects.toThrow("LEAD_NOT_FOUND");
  });

  it("bundles every related module's rows into one JSON file and marks the request COMPLETED", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(leadRow()) // lead fetch
      .mockResolvedValueOnce({ id: "req-1", status: "PROCESSING" }); // insertPrivacyRequest
    dbMocks.query.mockImplementation((sql: string) => {
      if (sql.includes('from "Opportunity"')) return Promise.resolve([{ id: "opp-1" }]);
      if (sql.includes('from "Activity"')) return Promise.resolve([{ id: "activity-1" }]);
      if (sql.includes('from "CommunicationSuppression"')) return Promise.resolve([{ id: "supp-1" }]);
      return Promise.resolve([]);
    });

    const result = await runPrivacyExportForLead(user, "lead-1");

    expect(result.status).toBe("COMPLETED");
    expect(storageMocks.writePrivateFile).toHaveBeenCalledTimes(1);
    const [, fileBuffer] = storageMocks.writePrivateFile.mock.calls[0];
    const bundle = JSON.parse(fileBuffer.toString());
    expect(bundle.lead.id).toBe("lead-1");
    expect(bundle.opportunities).toEqual([{ id: "opp-1" }]);
    expect(bundle.communicationSuppressions).toEqual([{ id: "supp-1" }]);

    const fileObjectInsert = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('insert into "FileObject"'));
    expect(fileObjectInsert).toBeTruthy();
    expect(String(fileObjectInsert![0])).toContain("'PRIVACY_REQUEST'");

    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(user, "EXPORT", "PRIVACY_REQUEST", "req-1", null, expect.any(Object), expect.objectContaining({ entityType: "LEAD", entityId: "lead-1" }));
  });

  it("marks the request FAILED and rethrows when bundling throws", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(leadRow())
      .mockResolvedValueOnce({ id: "req-1", status: "PROCESSING" });
    dbMocks.query.mockImplementation((sql: string) => {
      if (sql.includes('from "Opportunity"')) return Promise.reject(new Error("db exploded"));
      return Promise.resolve([]);
    });

    await expect(runPrivacyExportForLead(user, "lead-1")).rejects.toThrow("db exploded");

    const failCall = dbMocks.execute.mock.calls.find((c) => String(c[1]).includes("FAILED"));
    expect(failCall).toBeTruthy();
  });
});

describe("runPrivacyDeleteForLead", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(0);
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
    storageMocks.deletePrivateFile.mockClear();
  });

  it("throws LEAD_NOT_FOUND when the lead doesn't exist for this tenant", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(runPrivacyDeleteForLead(user, "missing")).rejects.toThrow("LEAD_NOT_FOUND");
  });

  it("blocks a privacy delete while impersonating, before even looking up the lead", async () => {
    const impersonatingUser = { ...user, isImpersonating: true };
    await expect(runPrivacyDeleteForLead(impersonatingUser, "lead-1")).rejects.toThrow("IMPERSONATION_BLOCKED:privacy_delete");
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
  });

  it("cascades deletes for a lead with no opportunities and fully deletes the lead itself", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(leadRow())
      .mockResolvedValueOnce({ id: "req-1", status: "PROCESSING" });
    dbMocks.query.mockResolvedValue([]); // no opportunities, no file objects

    const result = await runPrivacyDeleteForLead(user, "lead-1");

    expect(result.leadDeleted).toBe(true);
    expect(result.status).toBe("COMPLETED");
    expect(result.blockedReason).toBeNull();
    const leadDeleteCall = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('delete from "Lead"'));
    expect(leadDeleteCall).toBeTruthy();

    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(
      user,
      "DELETE",
      "PRIVACY_REQUEST",
      "req-1",
      null,
      null,
      expect.objectContaining({ entityType: "LEAD", entityId: "lead-1", leadDeleted: true }),
    );
  });

  // Owner decision 27 Dec 2026: the person's "don't contact" outlives the deletion.
  it("keeps the person's don't contact before anything is deleted, and counts it", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(leadRow({ doNotEmail: true })).mockResolvedValueOnce({ id: "req-1", status: "PROCESSING" });
    dbMocks.query.mockImplementation((sql: string) => Promise.resolve(sql.includes('select id from "Opportunity"') ? [{ id: "opp-1" }] : []));
    keepMocks.keepDoNotContact.mockClear().mockResolvedValueOnce(1);
    await runPrivacyDeleteForLead(user, "lead-1");
    expect(keepMocks.keepDoNotContact).toHaveBeenCalledWith(user, "tenant-a", expect.objectContaining({ id: "lead-1", doNotEmail: true }), ["opp-1"]);
    expect(keepMocks.keepDoNotContact.mock.invocationCallOrder[0]).toBeLessThan(dbMocks.execute.mock.invocationCallOrder[0]);
    expect(dbMocks.execute.mock.calls.some((call) => String(call[0]).includes('delete from "CommunicationSuppression"'))).toBe(false);
    expect(crmMocks.createAuditLog.mock.calls[0][6]).toMatchObject({ doNotContactKept: 1 });
  });

  it("deletes nothing when the don't contact couldn't be kept", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(leadRow()).mockResolvedValueOnce({ id: "req-1", status: "PROCESSING" });
    keepMocks.keepDoNotContact.mockRejectedValueOnce(new Error("connection lost"));
    await expect(runPrivacyDeleteForLead(user, "lead-1")).rejects.toThrow("connection lost");
    expect(dbMocks.execute.mock.calls.some((call) => String(call[0]).includes("delete from"))).toBe(false);
  });

  // Old parked minor (phase B ledger): the files were removed first, so a stop part-way left rows
  // pointing at files that were gone. Rows go first now; files only once their rows are deleted.
  const attachment = { id: "file-1", storageKey: "attachments/tenant-a/file-1.pdf" };
  function leadWithFiles() {
    dbMocks.queryOne
      .mockResolvedValueOnce(leadRow())
      .mockResolvedValueOnce({ id: "req-1", status: "PROCESSING" });
    dbMocks.query.mockImplementation((sql: string) => {
      if (sql.includes('from "WhatsAppMessage"')) return Promise.resolve([{ storageKey: "whatsapp/tenant-a/photo-1.jpg" }]);
      if (sql.includes('from "FileObject"')) return Promise.resolve([attachment]);
      return Promise.resolve([]);
    });
  }
  const orderOf = (mock: { mock: { calls: unknown[][]; invocationCallOrder: number[] } }, match: (call: unknown[]) => boolean) =>
    mock.mock.invocationCallOrder[mock.mock.calls.findIndex(match)];

  it("removes each stored file only after the row that names it is deleted", async () => {
    leadWithFiles();

    const result = await runPrivacyDeleteForLead(user, "lead-1");

    expect(result.status).toBe("COMPLETED");
    expect(storageMocks.deletePrivateFile).toHaveBeenCalledWith(attachment.storageKey);
    expect(storageMocks.deletePrivateFile).toHaveBeenCalledWith("whatsapp/tenant-a/photo-1.jpg");
    const attachmentRows = orderOf(dbMocks.execute, (call) => String(call[0]).includes('delete from "FileObject"') && String(call[0]).includes("'LEAD'"));
    const chatRows = orderOf(dbMocks.execute, (call) => String(call[0]).includes('delete from "WhatsAppConversation"'));
    const leadRowDeleted = orderOf(dbMocks.execute, (call) => String(call[0]).includes('delete from "Lead"'));
    const firstFile = Math.min(...storageMocks.deletePrivateFile.mock.invocationCallOrder);
    expect(attachmentRows).toBeLessThan(firstFile);
    expect(chatRows).toBeLessThan(firstFile);
    expect(leadRowDeleted).toBeLessThan(firstFile);
  });

  it("keeps the files when the erase stops before their rows are deleted", async () => {
    leadWithFiles();
    dbMocks.execute.mockImplementation((sql: string) => {
      if (sql.includes('delete from "FileObject"')) return Promise.reject(new Error("connection lost"));
      return Promise.resolve(0);
    });

    await expect(runPrivacyDeleteForLead(user, "lead-1")).rejects.toThrow("connection lost");

    expect(storageMocks.deletePrivateFile).not.toHaveBeenCalled();
    expect(dbMocks.execute.mock.calls.some((call) => String(call[0]).includes('update "PrivacyRequest"') || (Array.isArray(call[1]) && call[1].includes("FAILED")))).toBe(true);
  });

  it("still removes the files whose rows were deleted when the erase stops later", async () => {
    leadWithFiles();
    dbMocks.execute.mockImplementation((sql: string) => {
      if (sql.includes('delete from "EmailLog"')) return Promise.reject(new Error("connection lost"));
      return Promise.resolve(0);
    });

    await expect(runPrivacyDeleteForLead(user, "lead-1")).rejects.toThrow("connection lost");

    expect(storageMocks.deletePrivateFile).toHaveBeenCalledWith(attachment.storageKey);
    expect(storageMocks.deletePrivateFile).toHaveBeenCalledWith("whatsapp/tenant-a/photo-1.jpg");
  });

  it("says so when storage would not remove a file, instead of reading as complete", async () => {
    leadWithFiles();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    storageMocks.deletePrivateFile.mockImplementation((key: string) => (key === attachment.storageKey ? Promise.reject(new Error("storage is down")) : Promise.resolve(undefined)));

    const result = await runPrivacyDeleteForLead(user, "lead-1");

    expect(result.status).toBe("PARTIAL");
    expect(result.leadDeleted).toBe(true);
    expect(result.blockedReason).toBe("1 stored file could not be removed from storage.");
    expect(result.deletedCounts.storedFilesNotRemoved).toBe(1);
    // The log line counts the files; it never names them.
    const line = String(logged.mock.calls.find((call) => String(call[0]).includes("PRIVACY_DELETE_FILES_LEFT"))?.[0] ?? "");
    expect(line).toContain('"filesLeft":1');
    expect(line).not.toContain("file-1.pdf");
    logged.mockRestore();
    storageMocks.deletePrivateFile.mockReset().mockResolvedValue(undefined);
  });

  it("reports PARTIAL with a clear reason when an Opportunity delete is blocked, and keeps the Lead", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(leadRow())
      .mockResolvedValueOnce({ id: "req-1", status: "PROCESSING" });
    dbMocks.query.mockImplementation((sql: string) => {
      if (sql.includes('select id from "Opportunity"')) return Promise.resolve([{ id: "opp-1" }]);
      return Promise.resolve([]);
    });
    dbMocks.execute.mockImplementation((sql: string) => {
      if (sql.includes('delete from "Opportunity"')) return Promise.reject(Object.assign(new Error('update or delete on table "Opportunity" violates foreign key constraint'), { code: "23503" }));
      return Promise.resolve(0);
    });

    const result = await runPrivacyDeleteForLead(user, "lead-1");

    expect(result.status).toBe("PARTIAL");
    expect(result.leadDeleted).toBe(false);
    expect(result.blockedReason).toBe("The lead and 1 opportunity were kept: commission or other records that must stay are linked to it. The rest was deleted.");
    const leadDeleteAttempted = dbMocks.execute.mock.calls.some((c) => String(c[0]).includes('delete from "Lead"'));
    expect(leadDeleteAttempted).toBe(false); // never even attempted since a child Opportunity survived
  });
});

describe("getPrivacyRequestDownload", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
    storageMocks.readPrivateFile.mockReset().mockResolvedValue(Buffer.from("{}"));
  });

  it("throws PRIVACY_REQUEST_NOT_FOUND when the request doesn't exist", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ status: "ACTIVE", tenantStatus: "ACTIVE" }) // assertAccountActiveForDownload
      .mockResolvedValueOnce(null);
    await expect(getPrivacyRequestDownload(user, "req-1")).rejects.toThrow("PRIVACY_REQUEST_NOT_FOUND");
  });

  it("rejects downloading when the requesting user's account has been deactivated", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ status: "INACTIVE", tenantStatus: "ACTIVE" }); // assertAccountActiveForDownload
    await expect(getPrivacyRequestDownload(user, "req-1")).rejects.toThrow("ACCOUNT_DEACTIVATED");
  });

  it("throws PRIVACY_REQUEST_HAS_NO_FILE when the request never produced a file", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ status: "ACTIVE", tenantStatus: "ACTIVE" }) // assertAccountActiveForDownload
      .mockResolvedValueOnce({ id: "req-1", resultFileObjectId: null });
    await expect(getPrivacyRequestDownload(user, "req-1")).rejects.toThrow("PRIVACY_REQUEST_HAS_NO_FILE");
  });

  it("returns the file buffer and writes a DOWNLOAD audit entry", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ status: "ACTIVE", tenantStatus: "ACTIVE" }) // assertAccountActiveForDownload
      .mockResolvedValueOnce({ id: "req-1", resultFileObjectId: "file-1" })
      .mockResolvedValueOnce({ storageKey: "privacy-exports/tenant-a/file-1.json", originalFilename: "export.json", contentType: "application/json" });

    const file = await getPrivacyRequestDownload(user, "req-1");

    expect(file.filename).toBe("export.json");
    expect(storageMocks.readPrivateFile).toHaveBeenCalledWith("privacy-exports/tenant-a/file-1.json");
    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(user, "DOWNLOAD", "PRIVACY_REQUEST", "req-1", null, { filename: "export.json" }, null);
  });
});
