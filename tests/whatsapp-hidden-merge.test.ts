import { describe, expect, it } from "vitest";
import { MASKED_VALUE } from "@/lib/whatsapp/blanks";
import { blankSources, fillFrame, frameMark, HIDDEN_PART_NOTE, messageForViewer, messageFrame, valuesForViewer } from "@/lib/whatsapp/hidden-merge";
import type { TemplateComponent } from "@/lib/whatsapp/templates";
import { campaignValuesFor, hiddenBlanksFor, shownMessage, type StoredMessage } from "@/lib/server/whatsapp/shown-message";
import { templateMessageParts } from "@/lib/server/whatsapp/template-send";

// A value merged from a hidden field stays hidden after sending (owner, 26 Dec 2026, answer "C"): the text
// of a sent template message is drawn for the person asking. The customer got the real value.

type Rules = Record<string, Record<string, string>>;
/** A person as a request loads them: a role, and perhaps permission templates (which also apply to an admin). */
const person = (fieldPermissions: Rules = {}, more: Record<string, unknown> = {}) =>
  ({ id: "u1", tenantId: "t1", role: { permissions: { modules: { leads: "write", opportunities: "write" }, fieldPermissions } }, ...more }) as never;
const everyone = person();
const withTemplate = (rules: Rules, more: Record<string, unknown> = {}) => person({}, { permissionTemplates: [{ permissions: { fieldPermissions: rules } }], ...more });

const fee: TemplateComponent[] = [
  { type: "HEADER", format: "TEXT", text: "Fees for {{1}}" },
  { type: "BODY", text: "Hi {{1}}, your Gold plan fee of {{2}} is due. Call {{3}} or {{4}}. Plan: {{5}}. From {{6}} of {{7}}. {{8}}" },
  { type: "FOOTER", text: "Reply STOP to opt out" },
];
const feeValues = {
  "header.1": "MBA 2027", "body.1": "Asha", "body.2": "45,000", "body.3": "+91 98765 43210", "body.4": "Nikhil Owner", "body.5": "Gold",
  "body.6": "Sara Sender", "body.7": "Bright School", "body.8": "Bring your ID.",
};
const feeSources = {
  "header.1": "opportunity.title", "body.1": "lead.firstName", "body.2": "lead.fee_due", "body.3": "lead.phone", "body.4": "owner.name", "body.5": "opportunity.plan",
  "body.6": "sender.name", "body.7": "workspace.name", "body.8": "typed",
};
const FEE_TEXT = "Fees for MBA 2027\n\nHi Asha, your Gold plan fee of 45,000 is due. Call +91 98765 43210 or Nikhil Owner. Plan: Gold. From Sara Sender of Bright School. Bring your ID.\n\nReply STOP to opt out";

/** A message as it is stored and read back: by a person in the chat unless `more` says otherwise. */
function stored(components: TemplateComponent[], values: Record<string, never> | Record<string, unknown>, sources: Record<string, string>, more: Partial<StoredMessage> & { snapshot?: Record<string, unknown> } = {}): StoredMessage {
  const parts = templateMessageParts("t1", "m1", { name: "fee_note", language: "en", category: "UTILITY", components }, values as never, sources);
  const { snapshot, ...row } = more;
  return { body: parts.body, templateSnapshot: { ...parts.snapshot, ...snapshot }, source: "USER", ...row };
}
const feeMessage = (more: Parameters<typeof stored>[3] = {}) => stored(fee, feeValues, feeSources, more);
const text = (user: never, row: StoredMessage, leadName: string | null = "Asha Rao") => shownMessage(user, row, leadName).body;

describe("what a stored message keeps", () => {
  it("keeps the text with a mark for each blank, which filled in again is the text that was sent", () => {
    const row = feeMessage();
    const frame = messageFrame(row.templateSnapshot)!;
    expect(row.body).toBe(FEE_TEXT);
    expect(frame.text).toContain(`Hi ${frameMark("body.1")}, your Gold plan fee of ${frameMark("body.2")} is due.`);
    expect(frame.text).not.toContain("45,000");
    expect(fillFrame(frame.text, (blank) => (feeValues as Record<string, string>)[blank])).toBe(FEE_TEXT);
  });

  it("keeps each card's text the same way, and nothing for a login code", () => {
    const carousel: TemplateComponent[] = [{ type: "BODY", text: "Our courses, {{1}}" }, { type: "CAROUSEL", cards: [
      { components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "MBA from {{1}}" }] }, { components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "BBA, no blank" }] }] }];
    const file = (name: string) => ({ storageKey: `whatsapp/t1/x/${name}`, mimeType: "image/jpeg", fileName: name, size: 10 });
    const row = stored(carousel, { "body.1": "Asha", "card.0.header.media": file("a.jpg"), "card.0.body.1": "45,000", "card.1.header.media": file("b.jpg") }, {});
    expect(messageFrame(row.templateSnapshot)).toEqual({ text: `Our courses, ${frameMark("body.1")}`, cards: [`MBA from ${frameMark("card.0.body.1")}`, "BBA, no blank"] });
    const code = templateMessageParts("t1", "m1", { name: "otp", language: "en", category: "AUTHENTICATION", components: [{ type: "BODY", text: "{{1}} is your code" }] }, { code: "123456" }, { code: "lead.otp" });
    expect(messageFrame(code.snapshot)).toBeNull();
  });
});

describe("a blank filled from a field the person may not see", () => {
  it("shows the whole text to someone who may see every field", () => {
    const shown = shownMessage(everyone, feeMessage(), "Asha Rao");
    expect([shown.body, shown.hiddenPart]).toEqual([FEE_TEXT, false]);
  });

  it("a hidden custom field: only that blank is the placeholder, and the answer doesn't hold the value", () => {
    const shown = shownMessage(person({ leads: { fee_due: "hidden" } }), feeMessage(), "Asha Rao");
    expect(shown.body).toBe(FEE_TEXT.replace("45,000", MASKED_VALUE));
    expect(shown.hiddenPart).toBe(true);
    expect(JSON.stringify(shown)).not.toContain("45,000");
  });

  it("a hidden phone number: the blank is the placeholder, and a number someone typed is still taken out by pattern", () => {
    const hidden = person({ leads: { phone: "hidden" } });
    expect(text(hidden, feeMessage())).toBe(FEE_TEXT.replace("+91 98765 43210", MASKED_VALUE));
    const typed = stored(fee, { ...feeValues, "body.8": "Or call 9876543210." }, feeSources);
    expect(text(hidden, typed)).toContain(`Call ${MASKED_VALUE} or`);
    expect(text(hidden, typed)).toContain("Or call [number hidden].");
    expect(JSON.stringify(shownMessage(hidden, typed, "Asha Rao"))).not.toMatch(/98765/);
  });

  it("a hidden name hides the first-name blank; a hidden owner hides the owner's blank", () => {
    expect(text(person({ leads: { name: "hidden" } }), feeMessage())).toContain(`Hi ${MASKED_VALUE}, your`);
    const noOwner = text(person({ leads: { ownerId: "hidden" } }), feeMessage())!;
    expect(noOwner).toContain(`or ${MASKED_VALUE}. Plan`);
    // The sender of a person's own message is that person: the chat shows their name to everyone.
    expect(noOwner).toContain("From Sara Sender of");
  });

  it("\"the sender\" of a message nobody typed is the lead's owner, and is hidden with the owner", () => {
    const noOwner = person({ leads: { ownerId: "hidden" } });
    for (const row of [feeMessage({ source: "AUTOMATION" }), feeMessage({ source: "AUTOMATION", snapshot: { campaign: { id: "c1", name: "Drive" } } }), feeMessage({ snapshot: { campaignTest: { id: "c1", name: "Drive" } } })]) {
      expect(text(noOwner, row)).toContain(`From ${MASKED_VALUE} of Bright School`);
      expect(text(everyone, row)).toBe(FEE_TEXT);
    }
    expect(blankSources({ sources: { a: "sender.email", b: "lead.name", c: "" } }, true)).toEqual({ a: "owner.email", b: "lead.name" });
  });

  it("an opportunity's field follows the permissions of that opportunity's type", () => {
    const user = withTemplate({ "opportunity:type-a": { plan: "hidden" } });
    expect(text(user, feeMessage({ opportunityTypeId: "type-a" }))).toContain(`Plan: ${MASKED_VALUE}.`);
    expect(text(user, feeMessage({ opportunityTypeId: "type-b" }))).toBe(FEE_TEXT);
    // The type isn't known (the opportunity is gone, or the query didn't read it): hidden for any type counts.
    expect(text(user, feeMessage({ opportunityTypeId: null }))).toContain(`Plan: ${MASKED_VALUE}.`);
    expect(text(user, feeMessage())).toContain(`Plan: ${MASKED_VALUE}.`);
    // The words "Gold plan" of the template itself are not the blank, though the blank says "Gold" too.
    expect(text(user, feeMessage())).toContain("your Gold plan fee of 45,000");
  });

  it("someone whose role doesn't reach opportunities sees no opportunity value", () => {
    const user = { id: "u2", tenantId: "t1", role: { permissions: { modules: { leads: "write", opportunities: "none" } } } } as never;
    for (const row of [feeMessage({ snapshot: { opportunityId: "o1" } }), feeMessage({ source: "AUTOMATION" }), feeMessage({ snapshot: { campaignTest: { id: "c1", name: "Drive" } } })]) {
      const shown = text(user, row)!;
      expect(shown.startsWith(`Fees for ${MASKED_VALUE}\n\n`)).toBe(true);
      expect(shown).toContain(`Plan: ${MASKED_VALUE}.`);
      expect(shown).toContain("fee of 45,000");
    }
    // A person's own message about no opportunity: the blank holds the fallback their form showed them.
    expect(text(user, feeMessage())).toBe(FEE_TEXT);
    // A field hidden by a permission template stays hidden there, as the form had it.
    const both = { ...(user as object), permissionTemplates: [{ permissions: { fieldPermissions: { opportunity: { plan: "hidden" } } } }] } as never;
    expect(text(both, feeMessage())).toBe(FEE_TEXT.replace("Plan: Gold", `Plan: ${MASKED_VALUE}`));
  });

  it("fixed text, the workspace's name and what the sender typed are never hidden", () => {
    const strict = person({ leads: { fee_due: "hidden", name: "hidden", phone: "hidden", email: "hidden", ownerId: "hidden" } });
    const row = stored(fee, { ...feeValues, "body.2": "typed by hand", "body.5": "Gold" }, { ...feeSources, "body.2": "typed", "body.5": "text" });
    const shown = text(strict, row, null)!;
    expect(shown).toContain("fee of typed by hand is due");
    expect(shown).toContain("Plan: Gold. From Sara Sender of Bright School. Bring your ID.");
  });

  it("two blanks, one hidden", () => {
    const two: TemplateComponent[] = [{ type: "BODY", text: "{{1}} owes {{2}}." }];
    const row = stored(two, { "body.1": "Asha", "body.2": "45,000" }, { "body.1": "lead.firstName", "body.2": "lead.fee_due" });
    expect(text(person({ leads: { fee_due: "hidden" } }), row, null)).toBe(`Asha owes ${MASKED_VALUE}.`);
    expect(text(person({ leads: { fee_due: "hidden", name: "hidden" } }), row, null)).toBe(`${MASKED_VALUE} owes ${MASKED_VALUE}.`);
  });

  it("a workspace admin with a permission template that hides the field has it hidden too; one without sees it", () => {
    const admin = person({}, { isTenantAdmin: true });
    const limited = withTemplate({ lead: { fee_due: "hidden" } }, { isTenantAdmin: true });
    expect(text(admin, feeMessage())).toBe(FEE_TEXT);
    expect(text(limited, feeMessage())).toBe(FEE_TEXT.replace("45,000", MASKED_VALUE));
  });

  it("a card's text is drawn the same way", () => {
    const carousel: TemplateComponent[] = [{ type: "BODY", text: "Our courses" }, { type: "CAROUSEL", cards: [{ components: [{ type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "MBA, fee {{1}}" }] }] }];
    const row = stored(carousel, { "card.0.header.media": { storageKey: "whatsapp/t1/x/a.jpg", mimeType: "image/jpeg", fileName: "a.jpg", size: 10 }, "card.0.body.1": "45,000" }, { "card.0.header.media": "file", "card.0.body.1": "lead.fee_due" });
    const shown = shownMessage(person({ leads: { fee_due: "hidden" } }), row, null);
    expect([shown.body, shown.template?.cards?.[0].body, shown.template?.cards?.[0].media?.name, shown.hiddenPart]).toEqual(["Our courses", `MBA, fee ${MASKED_VALUE}`, "a.jpg", true]);
    expect(JSON.stringify(shown)).not.toContain("45,000");
    expect(shownMessage(everyone, row, null).template?.cards?.[0].body).toBe("MBA, fee 45,000");
  });

  it("a hidden value that shows nowhere (a coupon code, a link's ending) changes nothing and needs no note", () => {
    const coupon: TemplateComponent[] = [{ type: "BODY", text: "Your code is on the button." }, { type: "BUTTONS", buttons: [{ type: "COPY_CODE", example: "X" }] }];
    const row = stored(coupon, { "button.0": "SAVE45" }, { "button.0": "lead.fee_due" });
    const shown = shownMessage(person({ leads: { fee_due: "hidden" } }), row, null);
    expect([shown.body, shown.hiddenPart]).toEqual(["Your code is on the button.", false]);
    expect(JSON.stringify(shown)).not.toContain("SAVE45");
  });

  it("a file or a place that came from a hidden blank is left out, and the file isn't theirs to open", () => {
    // No file or place can be read from a field today; the rule is there for the day one can.
    const snapshot = { name: "x", sources: { "header.media": "lead.brochure", "header.location": "lead.campus", "body.1": "text" }, values: { "body.1": "hello" }, frame: { text: `Say ${frameMark("body.1")}` },
      shown: { media: { kind: "IMAGE", name: "secret.jpg" }, location: { name: "Campus", address: "1 Road", point: "1, 2" } } };
    const user = person({ leads: { brochure: "hidden", campus: "hidden" } });
    const shown = shownMessage(user, { body: "Say hello", templateSnapshot: snapshot, source: "USER" }, null);
    expect([shown.body, shown.template?.media ?? null, shown.template?.location ?? null, shown.hiddenPart]).toEqual(["Say hello", null, null, true]);
    expect(JSON.stringify(shown)).not.toMatch(/secret\.jpg|Campus/);
    expect([...hiddenBlanksFor(user, { templateSnapshot: snapshot, source: "USER" })].sort()).toEqual(["header.location", "header.media"]);
    expect(hiddenBlanksFor(everyone, { templateSnapshot: snapshot, source: "USER" }).size).toBe(0);
  });
});

describe("messages from before this was kept", () => {
  const old = { body: "Hi Asha, your fee of 45,000 is due. Call 9876543210.", templateSnapshot: { name: "fee_note", language: "en", buttons: [], components: [] }, source: "USER" };

  it("a message without sources is shown as it always was", () => {
    const strict = person({ leads: { fee_due: "hidden" } });
    expect(shownMessage(strict, old, "Asha Rao")).toMatchObject({ body: old.body, hiddenPart: false });
    // The pattern rules still apply to it, as they did.
    expect(text(person({ leads: { fee_due: "hidden", phone: "hidden" } }), old)).toBe("Hi Asha, your fee of 45,000 is due. Call [number hidden].");
    expect(hiddenBlanksFor(strict, old).size).toBe(0);
  });

  it("a text message and a received message are untouched", () => {
    const strict = person({ leads: { fee_due: "hidden" } });
    expect(shownMessage(strict, { body: "The fee is 45,000", templateSnapshot: null, source: "USER" }, null)).toEqual({ body: "The fee is 45,000", template: null, hiddenPart: false });
    expect(shownMessage(strict, { body: null, templateSnapshot: null, source: null }, null).body).toBeNull();
  });

  it("sources without a frame (never released): the whole text is the placeholder for someone with a hidden field, and whole for everyone else", () => {
    const row = { body: "Hi Asha, your fee of 45,000 is due.", templateSnapshot: { name: "fee_note", sources: { "body.1": "lead.firstName", "body.2": "lead.fee_due" }, values: { "body.1": "Asha", "body.2": "45,000" } }, source: "USER" };
    expect(shownMessage(person({ leads: { fee_due: "hidden" } }), row, null)).toMatchObject({ body: MASKED_VALUE, hiddenPart: true });
    expect(shownMessage(everyone, row, null)).toMatchObject({ body: row.body, hiddenPart: false });
  });

  it("a login-code message shows no value to anyone, so nothing is replaced", () => {
    const row = { body: "Login code sent", templateSnapshot: { name: "otp", sources: { code: "lead.otp" }, values: {}, shown: { loginCode: true } }, source: "AUTOMATION" };
    expect(shownMessage(person({ leads: { otp: "hidden" } }), row, null)).toMatchObject({ body: "Login code sent", hiddenPart: false, template: { loginCode: true } });
  });
});

describe("the rules by themselves", () => {
  it("a value is put in as it is, never read again as a mark", () => {
    const tricky = frameMark("body.2");
    expect(fillFrame(`A ${frameMark("body.1")} B ${frameMark("body.2")}`, (blank) => (blank === "body.1" ? tricky : "two"))).toBe(`A ${tricky} B two`);
    expect(messageForViewer("x", { name: "n" }, new Set()).body).toBe("x");
    expect(messageForViewer("x", null, new Set(["body.1"]))).toEqual({ body: "x", snapshot: null, hiddenPart: false });
  });

  it("a campaign's preview before it is sent: hidden blanks hold the placeholder", () => {
    const sources = { "body.1": "lead.firstName", "body.2": "lead.fee_due", "body.3": "sender.name" };
    const values = { "body.1": "Asha", "body.2": "45,000", "body.3": "Nikhil Owner" };
    expect(campaignValuesFor(person({ leads: { fee_due: "hidden", ownerId: "hidden" } }), values, sources)).toEqual({ values: { "body.1": "Asha", "body.2": MASKED_VALUE, "body.3": MASKED_VALUE }, hiddenPart: true });
    expect(campaignValuesFor(everyone, values, sources)).toEqual({ values, hiddenPart: false });
    expect(valuesForViewer({ a: "1" }, new Set(["b"]))).toEqual({ values: { a: "1" }, hiddenPart: false });
  });

  it("the note is one plain sentence", () => {
    expect(HIDDEN_PART_NOTE).toBe("Part of this message is hidden from you.");
  });
});

// Owner decision, 27 Dec 2026: someone who has the chat through an opportunity and can't open its lead.
describe("a message for someone who can't open the chat's lead", () => {
  const closed = (ids: string[]) => ({ opportunityId: ids[0] ?? null, title: "MBA", typeId: null, opportunityIds: new Set(ids) });
  const about = (opportunityId: string | null) => feeMessage({ snapshot: { opportunityId } });
  const M = MASKED_VALUE;
  it("hides the lead's other fields and its owner's; the student's name and phone, their opportunity and the sender are read", () => {
    const shown = shownMessage(everyone, about("o1"), "Asha Rao", closed(["o1"]));
    expect(shown.body).toBe(`Fees for MBA 2027\n\nHi Asha, your Gold plan fee of ${M} is due. Call +91 98765 43210 or ${M}. Plan: Gold. From Sara Sender of Bright School. Bring your ID.\n\nReply STOP to opt out`);
    expect(shown.hiddenPart).toBe(true);
  });
  it("hides another opportunity's fields, and those of a campaign's message that doesn't say whose they are", () => {
    expect(shownMessage(everyone, about("o2"), "Asha Rao", closed(["o1"])).body).toContain(`Fees for ${M}`);
    const fromCampaign = shownMessage(everyone, { ...about(null), source: "AUTOMATION" }, "Asha Rao", closed(["o1"])).body;
    expect(fromCampaign).toContain(`Plan: ${M}. From ${M} of`);
  });
  it("a name or phone hidden by a permission template stays hidden too", () => {
    expect(shownMessage(person({ leads: { name: "hidden" } }), about("o1"), "Asha Rao", closed(["o1"])).body).toContain(`Hi ${M}, your`);
    expect(shownMessage(person({ leads: { phone: "hidden" } }), about("o1"), "Asha Rao", closed(["o1"])).body).toContain(`Call ${M} or ${M}`);
  });
  it("reads as before for someone who can open the lead", () => {
    expect(shownMessage(everyone, about("o1"), "Asha Rao").body).toBe(FEE_TEXT);
  });
});
