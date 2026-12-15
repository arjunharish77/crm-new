import { describe, expect, it, vi } from "vitest";
import {
  ALL_FLAGS_EDITABLE, apiKeyFlagAccess, flagNoteTexts, flagResultsForApi, hasFlagCells, invalidFlagReason,
  parseApiFlagFields, parseFlagCell, planFlagIntake, takeFlagCells, type FlagAccessMap,
} from "@/lib/contact-flag-intake";
import { NO_CONTACT_FLAGS, flagChangeLabel } from "@/lib/contact-flags";

// P3 WP-3M: the do-not-contact flags arriving with a lead (CSV import, lead API, website push).
describe("parseFlagCell: true/false, yes/no, 1/0 only", () => {
  it.each([
    ["true", true], ["TRUE", true], [" Yes ", true], ["yes", true], ["1", true], [true, true], [1, true],
    ["false", false], ["False", false], ["no", false], ["NO", false], ["0", false], [false, false], [0, false],
  ])("%j -> %s", (raw, value) => {
    expect(parseFlagCell(raw)).toEqual({ kind: "value", value });
  });
  it.each([[""], ["   "], [undefined], [null]])("%j is blank", raw => {
    expect(parseFlagCell(raw)).toEqual({ kind: "blank" });
  });
  it.each([["y"], ["n"], ["on"], ["off"], ["2"], ["-1"], ["maybe"], ["=1+1"], [2], [0.5], [{}]])("%j is refused", raw => {
    expect(parseFlagCell(raw).kind).toBe("invalid");
  });
  it("keeps a short preview of a refused value for the reason", () => {
    const cell = parseFlagCell(`  ${"x".repeat(100)}  `);
    expect(cell).toEqual({ kind: "invalid", raw: "x".repeat(40) });
  });
});

describe("planFlagIntake", () => {
  const readOnlyEmail: FlagAccessMap = { ...ALL_FLAGS_EDITABLE, doNotEmail: "readonly", doNotSms: "hidden" };

  it("create: blank cells stay false; true turns on; false stays off", () => {
    const plan = planFlagIntake({ doNotEmail: parseFlagCell("yes"), doNotCall: parseFlagCell(""), doNotSms: parseFlagCell("no") }, ALL_FLAGS_EDITABLE, NO_CONTACT_FLAGS);
    expect(plan.toSet).toEqual(["doNotEmail"]);
    expect(plan.invalid).toEqual([]);
    expect(plan.notes).toEqual([{ flag: "doNotEmail", outcome: "SET" }, { flag: "doNotSms", outcome: "OFF" }]);
  });

  it("update: a blank cell leaves the flag unchanged (no note, nothing set) even when it is on", () => {
    const plan = planFlagIntake({ doNotEmail: { kind: "blank" } }, ALL_FLAGS_EDITABLE, { ...NO_CONTACT_FLAGS, doNotEmail: true });
    expect(plan).toEqual({ invalid: [], toSet: [], notes: [] });
  });

  it("merge keeps the stricter value: false never clears a flag that is already on", () => {
    const plan = planFlagIntake({ doNotEmail: parseFlagCell("false"), doNotCall: parseFlagCell("1") }, ALL_FLAGS_EDITABLE, { ...NO_CONTACT_FLAGS, doNotEmail: true, doNotCall: true });
    expect(plan.toSet).toEqual([]);
    expect(plan.notes).toEqual([{ flag: "doNotEmail", outcome: "KEPT_ON" }, { flag: "doNotCall", outcome: "ALREADY_ON" }]);
  });

  it("a flag without edit permission (read-only or hidden) is skipped with a reason; others still apply", () => {
    const plan = planFlagIntake({ doNotEmail: parseFlagCell("yes"), doNotSms: parseFlagCell("rubbish"), doNotCall: parseFlagCell("yes") }, readOnlyEmail, NO_CONTACT_FLAGS);
    expect(plan.toSet).toEqual(["doNotCall"]);
    // A skipped cell is ignored entirely, so its (invalid) value doesn't fail the row.
    expect(plan.invalid).toEqual([]);
    expect(plan.notes).toEqual([{ flag: "doNotEmail", outcome: "NOT_EDITABLE" }, { flag: "doNotCall", outcome: "SET" }, { flag: "doNotSms", outcome: "NOT_EDITABLE" }]);
    expect(flagNoteTexts(plan.notes)).toEqual([
      "Do not Email: skipped: you don't have permission to edit this field",
      "Do not Call: turned on",
      "Do not SMS: skipped: you don't have permission to edit this field",
    ]);
  });

  it("an unaccepted value is reported for the row, with a clear reason", () => {
    const plan = planFlagIntake({ doNotWhatsapp: parseFlagCell("y") }, ALL_FLAGS_EDITABLE, null);
    expect(plan.invalid).toEqual([{ flag: "doNotWhatsapp", raw: "y" }]);
    expect(invalidFlagReason(plan.invalid)).toBe('Do not WhatsApp: "y" is not accepted. Use true/false, yes/no or 1/0.');
  });

  it("takeFlagCells removes the four keys from a mapped row; hasFlagCells ignores blanks", () => {
    const payload: Record<string, unknown> = { name: "Asha", doNotEmail: "yes", doNotSms: "" };
    const cells = takeFlagCells(payload);
    expect(payload).toEqual({ name: "Asha" });
    expect(cells).toEqual({ doNotEmail: { kind: "value", value: true }, doNotSms: { kind: "blank" } });
    expect(hasFlagCells(cells)).toBe(true);
    expect(hasFlagCells({ doNotSms: { kind: "blank" } })).toBe(false);
  });
});

describe("API fields", () => {
  it("booleans only; null or omitted means blank; strings are refused", () => {
    expect(parseApiFlagFields({ name: "A", doNotEmail: true, doNotCall: null })).toEqual({ cells: { doNotEmail: { kind: "value", value: true }, doNotCall: { kind: "blank" } }, invalid: [] });
    expect(parseApiFlagFields({ doNotSms: "yes", doNotWhatsapp: 1 }).invalid).toEqual(["doNotSms", "doNotWhatsapp"]);
    expect(parseApiFlagFields(null)).toEqual({ cells: {}, invalid: [] });
  });
  it("API response results", () => {
    expect(flagResultsForApi([{ flag: "doNotEmail", outcome: "SET" }, { flag: "doNotSms", outcome: "NOT_EDITABLE" }])).toEqual({ doNotEmail: "SET", doNotSms: "NOT_EDITABLE" });
  });
  it("API keys: the key's scope decides (full or create/update), and an object scope can withhold the flags", () => {
    expect(apiKeyFlagAccess({ leads: "full" }).doNotEmail).toBe("editable");
    expect(apiKeyFlagAccess({ leads: { create: true } }).doNotSms).toBe("editable");
    expect(apiKeyFlagAccess({ leads: { create: true, contactFlags: false } }).doNotEmail).toBe("readonly");
    expect(apiKeyFlagAccess({ leads: { read: true } }).doNotEmail).toBe("readonly");
    expect(apiKeyFlagAccess({}).doNotCall).toBe("readonly");
    expect(apiKeyFlagAccess(null).doNotCall).toBe("readonly");
  });
});

describe("history labels name the channel", () => {
  it("import / API / website push references; otherwise the source label", () => {
    expect(flagChangeLabel("BULK", "import:job-1")).toBe("Imported from a CSV file");
    expect(flagChangeLabel("USER", "api-key:")).toBe("Sent with the lead through the API");
    expect(flagChangeLabel("USER", "api:leads")).toBe("Set with the lead by a team member");
    expect(flagChangeLabel("USER", "inbound-webhook")).toBe("Sent with the lead by your website (inbound webhook)");
    expect(flagChangeLabel("HARD_BOUNCE", null)).toBe("An email to this address hard-bounced");
  });
});

describe("applyFlagIntakeToLead (in the caller's transaction)", () => {
  const fakeTx = (flags: Record<string, boolean> | null) => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    return {
      calls,
      query: vi.fn(async (sql: string, values: unknown[] = []) => {
        calls.push({ sql, values });
        if (sql.includes('select "doNotEmail"')) return { rows: flags ? [flags] : [] };
        return { rows: [] };
      }),
    };
  };
  const context = { source: "BULK" as const, actor: { kind: "USER" as const, userId: "u1" }, sourceRef: "import:job-1", batchId: "job-1" };

  it("turns on only what was asked and is off, with one BULK history row per flag (import reference)", async () => {
    const { applyFlagIntakeToLead } = await import("@/lib/server/contact-flag-intake");
    const tx = fakeTx({ doNotEmail: false, doNotCall: true, doNotSms: false, doNotWhatsapp: false });
    let seen: unknown = null;
    const result = await applyFlagIntakeToLead(tx as never, "t1", "l1", {
      cells: { doNotEmail: parseFlagCell("yes"), doNotCall: parseFlagCell("no"), doNotSms: parseFlagCell("") }, access: ALL_FLAGS_EDITABLE, context, onResult: r => { seen = r; },
    }, { suppressedAddressFlagged: false });
    expect(result?.flags).toEqual({ doNotEmail: true, doNotCall: true, doNotSms: false, doNotWhatsapp: false });
    expect(result?.plan.notes).toEqual([{ flag: "doNotEmail", outcome: "SET" }, { flag: "doNotCall", outcome: "KEPT_ON" }]);
    expect(seen).toBe(result);
    expect(tx.calls[0].sql).toContain("for update");
    const update = tx.calls.find(call => call.sql.startsWith('update "Lead"'))!;
    expect(update.sql).toContain('"doNotEmail" = true');
    expect(update.sql).not.toContain("doNotCall");
    const history = tx.calls.find(call => call.sql.includes('insert into "LeadContactFlagChange"'))!;
    expect(history.values.slice(0, 8)).toEqual(["t1", "BULK", "USER", "u1", null, null, "import:job-1", "job-1"]);
    expect(history.values[9]).toEqual(["l1"]);
    expect(history.values[10]).toEqual(["doNotEmail"]);
  });

  it("writes nothing when nothing changes; null when the lead isn't there; refuses an invalid value", async () => {
    const { applyFlagIntakeToLead, FlagIntakeError } = await import("@/lib/server/contact-flag-intake");
    const tx = fakeTx({ doNotEmail: true, doNotCall: false, doNotSms: false, doNotWhatsapp: false });
    await applyFlagIntakeToLead(tx as never, "t1", "l1", { cells: { doNotEmail: parseFlagCell("true") }, access: ALL_FLAGS_EDITABLE, context });
    expect(tx.calls).toHaveLength(1);
    expect(await applyFlagIntakeToLead(fakeTx(null) as never, "t1", "gone", { cells: {}, access: ALL_FLAGS_EDITABLE, context })).toBeNull();
    await expect(applyFlagIntakeToLead(fakeTx({ doNotEmail: false }) as never, "t1", "l1", { cells: { doNotEmail: parseFlagCell("y") }, access: ALL_FLAGS_EDITABLE, context }))
      .rejects.toBeInstanceOf(FlagIntakeError);
  });

  it("prepareApiFlagIntake: refuses non-booleans, no intake when nothing was sent, results after the write", async () => {
    const { prepareApiFlagIntake, applyFlagIntakeToLead } = await import("@/lib/server/contact-flag-intake");
    expect(prepareApiFlagIntake({ doNotEmail: "yes" }, ALL_FLAGS_EDITABLE, context)).toEqual({ ok: false, message: "doNotEmail must be true or false (omit it, or send null, to leave it unchanged)" });
    const none = prepareApiFlagIntake({ name: "A", doNotEmail: null }, ALL_FLAGS_EDITABLE, context);
    expect(none.ok && none.intake).toBeNull();
    const some = prepareApiFlagIntake({ doNotEmail: true, doNotSms: true }, { ...ALL_FLAGS_EDITABLE, doNotSms: "readonly" }, context);
    if (!some.ok || !some.intake) throw new Error("expected an intake");
    expect(some.results()).toBeNull();
    await applyFlagIntakeToLead(fakeTx({ doNotEmail: false, doNotSms: false }) as never, "t1", "l1", some.intake);
    expect(some.results()).toEqual({ doNotEmail: "SET", doNotSms: "NOT_EDITABLE" });
  });
});
