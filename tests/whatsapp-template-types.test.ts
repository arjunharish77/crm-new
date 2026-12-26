import { describe, expect, it } from "vitest";
import { stepSettings, whatsAppStepProblem, WHATSAPP_STEP_PROBLEMS } from "@/lib/whatsapp/automation-step";
import { blankRules, blankSettings, MEDIA_REUSE_MS, setupState, shownBlanks, templateType, TEMPLATE_TYPES, valuesFromDefaults, valuesFromPerson } from "@/lib/whatsapp/blanks";
import { CAMPAIGN_HOLDS, CAMPAIGN_REFUSALS } from "@/lib/whatsapp/campaigns";
import { headerAccept, headerFileFits } from "@/lib/whatsapp/files";
import { parseMetaWebhook } from "@/lib/whatsapp/meta-events";
import { SEND_ERRORS } from "@/lib/whatsapp/rules";
import {
  CATALOGUE_REASON, expiryWords, fileRefs, FLOW_DATA_REASON, isLoginCodeTemplate, LOGIN_CODE_REASON, LOGIN_CODE_SENT, metaTemplateParameters, missingTemplateValues, offerEndsAt, parseExpiry,
  renderTemplate, sendComponents, shownTemplate, templateBlockedReason, templateFields, tooLongTemplateValues, type TemplateComponent,
} from "@/lib/whatsapp/templates";
import { offerEnd } from "@/lib/server/whatsapp/blanks";
import { filesToSend } from "@/lib/server/whatsapp/template-files";
import { templateMessageParts, templateToSend } from "@/lib/server/whatsapp/template-send";

// Every WhatsApp template type (owner decision W15, 25 Dec 2026). The requests are compared with the
// examples in Meta's documentation as read on 26 Dec 2026; each example is quoted above its test.

const approved = (components: TemplateComponent[], category = "MARKETING") => ({ status: "APPROVED", category, components });
const body: TemplateComponent = { type: "BODY", text: "Hi {{1}}, see you on {{2}}." };
const file = (name: string, mimeType = "image/jpeg") => ({ storageKey: `whatsapp/t/templates/x/${name}`, mimeType, fileName: name, size: 2048 });
const keys = (components: TemplateComponent[], category?: string) => templateFields(components, category).map((field) => [field.key, field.kind ?? "text"]);

describe("a picture, video or file on top", () => {
  const picture: TemplateComponent[] = [{ type: "HEADER", format: "IMAGE" }, body, { type: "FOOTER", text: "Reply STOP to opt out" }];
  const values = { "header.media": file("open-day.jpg"), "body.1": "Asha", "body.2": "Saturday" };

  it("is a blank of its own, named for the settings and its filter", () => {
    expect(keys(picture)).toEqual([["header.media", "file"], ["body.1", "text"], ["body.2", "text"]]);
    expect(templateFields(picture)[0]).toMatchObject({ label: "Picture on top", media: "IMAGE" });
    expect(templateFields([{ type: "HEADER", format: "VIDEO" }, body])[0]).toMatchObject({ label: "Video on top", media: "VIDEO" });
    expect(templateFields([{ type: "header", format: "document" }, body])[0]).toMatchObject({ label: "File on top", media: "DOCUMENT" });
    expect([templateType(approved(picture)), TEMPLATE_TYPES.IMAGE, templateType(approved([{ type: "HEADER", format: "DOCUMENT" }, body]))]).toEqual(["IMAGE", "Picture on top", "DOCUMENT"]);
    expect(templateBlockedReason(approved(picture))).toBeNull();
  });

  // Meta: {"type":"header","parameters":[{"type":"image","image":{"id":"<MEDIA_ID>"}}]}
  it("is sent by the id Meta gave the uploaded file, which is put in at the moment of sending", () => {
    const stored = metaTemplateParameters(picture, values);
    expect(stored).toEqual([
      { type: "header", parameters: [{ type: "image", image: { id: "crm-file:header.media" } }] },
      { type: "body", parameters: [{ type: "text", text: "Asha" }, { type: "text", text: "Saturday" }] },
    ]);
    expect(fileRefs(stored)).toEqual(["header.media"]);
    expect(sendComponents(stored, { "header.media": "1602186516975000" }, 0)).toEqual([
      { type: "header", parameters: [{ type: "image", image: { id: "1602186516975000" } }] },
      { type: "body", parameters: [{ type: "text", text: "Asha" }, { type: "text", text: "Saturday" }] },
    ]);
    // Without the id it is not sent at all.
    expect(sendComponents(stored, {}, 0)).toBeNull();
    // A document carries its file name.
    expect(metaTemplateParameters([{ type: "HEADER", format: "DOCUMENT" }, { type: "BODY", text: "Your receipt." }], { "header.media": file("receipt.pdf", "application/pdf") })[0])
      .toEqual({ type: "header", parameters: [{ type: "document", document: { id: "crm-file:header.media", filename: "receipt.pdf" } }] });
    expect(metaTemplateParameters([{ type: "HEADER", format: "VIDEO" }, { type: "BODY", text: "Watch." }], { "header.media": file("tour.mp4", "video/mp4") })[0])
      .toEqual({ type: "header", parameters: [{ type: "video", video: { id: "crm-file:header.media" } }] });
  });

  it("needs a default file or the switch, like a text blank; the person sending swaps it only with the switch on", () => {
    const template = (variables: Record<string, unknown>, legacyBlanks = false) => ({ components: picture, variables, legacyBlanks });
    const text = { "body.1": { source: "lead.firstName", editable: false }, "body.2": { source: "text", value: "Saturday", editable: false } };
    expect(setupState(template(text))).toBe("NEEDS_SETUP");
    // A template from before the release keeps the old rule for its words, but its file was never sendable: it needs set-up.
    expect(setupState(template({}, true))).toBe("NEEDS_SETUP");
    expect(setupState(template({ ...text, "header.media": { source: "none", editable: true } }))).toBe("READY");
    const locked = blankRules(template({ ...text, "header.media": { source: "file", file: file("open-day.jpg"), editable: false } }));
    expect(setupState(template({ ...text, "header.media": { source: "file", file: file("open-day.jpg"), editable: false } }))).toBe("READY");
    const merge = { "lead.firstName": "Asha" };
    // The form is told the file's name, type and size, never where it is stored.
    const shown = shownBlanks(locked, merge, new Set());
    expect(shown[0]).toEqual({ key: "header.media", editable: false, masked: false, value: "open-day.jpg", kind: "file", media: "IMAGE", file: { name: "open-day.jpg", type: "image/jpeg", size: 2048 } });
    expect(JSON.stringify(shown)).not.toContain("whatsapp/t/templates");
    expect(valuesFromPerson(locked, merge, new Set(), {})).toMatchObject({ values: { "header.media": file("open-day.jpg"), "body.1": "Asha", "body.2": "Saturday" }, sources: { "header.media": "file", "body.1": "lead.firstName", "body.2": "text" } });
    // A locked file can't be swapped, by a request made by hand either.
    expect(valuesFromPerson(locked, merge, new Set(), {}, { "header.media": file("mine.jpg") })).toEqual({ refusal: "BLANK_LOCKED", key: "header.media" });
    const open = blankRules(template({ ...text, "header.media": { source: "file", file: file("open-day.jpg"), editable: true } }));
    expect(valuesFromPerson(open, merge, new Set(), {})).toMatchObject({ values: { "header.media": file("open-day.jpg") }, sources: { "header.media": "file" } });
    expect(valuesFromPerson(open, merge, new Set(), {}, { "header.media": file("mine.jpg") })).toMatchObject({ values: { "header.media": file("mine.jpg") }, sources: { "header.media": "upload" } });
    // No default and the switch on: the person has to choose one.
    const bare = blankRules(template({ ...text, "header.media": { source: "none", editable: true } }));
    expect(valuesFromPerson(bare, merge, new Set(), {})).toEqual({ refusal: "FIELDS_REQUIRED", key: "header.media" });
    // A campaign or an automation gets the default file.
    expect(valuesFromDefaults(locked, merge)["header.media"]).toEqual(file("open-day.jpg"));
    expect(missingTemplateValues(picture, valuesFromDefaults(blankRules(template(text)), merge)).map((field) => field.key)).toEqual(["header.media"]);
  });

  it("takes only the kind of file its heading shows", () => {
    expect([headerFileFits("IMAGE", "image/jpeg", "IMAGE"), headerFileFits("IMAGE", "image/webp", "IMAGE"), headerFileFits("IMAGE", "application/pdf", "DOCUMENT")]).toEqual([true, false, false]);
    expect([headerFileFits("VIDEO", "video/mp4", "VIDEO"), headerFileFits("DOCUMENT", "application/pdf", "DOCUMENT"), headerFileFits("DOCUMENT", "image/png", "IMAGE")]).toEqual([true, true, false]);
    expect(headerAccept("IMAGE")).toBe(".jpg,.jpeg,.png");
    expect(headerAccept("VIDEO").split(",")).toContain(".mp4");
  });

  it("previews with the file by name, and keeps what the bubble needs with the message", () => {
    expect(renderTemplate(picture, values)).toMatchObject({ header: null, body: "Hi Asha, see you on Saturday.", footer: "Reply STOP to opt out", media: { kind: "IMAGE", name: "open-day.jpg" } });
    expect(renderTemplate(picture, {}).media).toEqual({ kind: "IMAGE", name: null });
    const parts = templateMessageParts("tenant", "message", { name: "open_day", language: "en", category: "MARKETING", components: picture, variables: { "header.media": { source: "file", file: file("open-day.jpg") } } }, values, { "header.media": "file", "body.1": "lead.firstName", "body.2": "typed" });
    expect(parts.body).toBe("Hi Asha, see you on Saturday.\n\nReply STOP to opt out");
    expect(parts.snapshot).toMatchObject({
      name: "open_day", language: "en", category: "MARKETING", values: { "header.media": "open-day.jpg", "body.1": "Asha", "body.2": "Saturday" },
      sources: { "header.media": "file", "body.1": "lead.firstName", "body.2": "typed" },
      files: { "header.media": { ...file("open-day.jpg"), shared: true } }, shown: { media: { kind: "IMAGE", name: "open-day.jpg", type: "image/jpeg", size: 2048 } },
    });
    // What reaches a browser: no storage key.
    const shown = shownTemplate(parts.snapshot);
    expect(shown).toEqual({ name: "open_day", buttons: [], media: { kind: "IMAGE", name: "open-day.jpg", key: "header.media", type: "image/jpeg", size: 2048 } });
    expect(JSON.stringify(shown)).not.toContain("storageKey");
    // A file the sender chose is not the template's: it is uploaded for that message alone.
    expect(templateMessageParts("tenant", "message", { name: "open_day", language: "en", category: "MARKETING", components: picture, variables: {} }, { ...values, "header.media": file("mine.jpg") }).snapshot.files).toEqual({ "header.media": { ...file("mine.jpg"), shared: false } });
    expect(() => templateMessageParts("tenant", "message", { name: "open_day", language: "en", category: "MARKETING", components: picture }, { "body.1": "Asha", "body.2": "Saturday" })).toThrow("FIELDS_REQUIRED");
  });

  it("uses an earlier upload again for 25 days, for the same file on the same number", () => {
    const now = Date.parse("2027-01-20T00:00:00Z");
    const snapshot = { components: metaTemplateParameters(picture, values), files: { "header.media": { ...file("open-day.jpg"), shared: true } } };
    const kept = (at: string, storageKey = file("open-day.jpg").storageKey) => ({ "header.media": { source: "file", file: file("open-day.jpg"), uploads: { "number-1": { id: "media-7", at, storageKey } } } });
    expect(filesToSend(snapshot, kept("2027-01-10T00:00:00Z"), "number-1", now)).toEqual([{ key: "header.media", file: file("open-day.jpg"), shared: true, mediaId: "media-7" }]);
    // Another number, an upload older than 25 days, or an upload of the file that was the default before: uploaded again.
    expect(filesToSend(snapshot, kept("2027-01-10T00:00:00Z"), "number-2", now)![0].mediaId).toBeNull();
    expect(filesToSend(snapshot, kept(new Date(now - MEDIA_REUSE_MS - 1000).toISOString()), "number-1", now)![0].mediaId).toBeNull();
    expect(filesToSend(snapshot, kept("2027-01-10T00:00:00Z", "whatsapp/t/templates/x/old.jpg"), "number-1", now)![0].mediaId).toBeNull();
    // A file one person chose is never taken from the template's uploads.
    expect(filesToSend({ ...snapshot, files: { "header.media": { ...file("open-day.jpg"), shared: false } } }, kept("2027-01-10T00:00:00Z"), "number-1", now)![0].mediaId).toBeNull();
    // A message that names a file it doesn't hold can't be sent.
    expect(filesToSend({ components: snapshot.components, files: {} }, {}, "number-1", now)).toBeNull();
    expect(blankSettings(kept("2027-01-10T00:00:00Z"))["header.media"].uploads).toBeDefined();
  });
});

describe("a place on top", () => {
  const place: TemplateComponent[] = [{ type: "HEADER", format: "LOCATION" }, { type: "BODY", text: "Visit us." }];
  // Meta: {"type":"header","parameters":[{"type":"location","location":{"latitude":"34.01881798498779","longitude":"-118.46708679200001","name":"Lucky Shrub - Santa Monica","address":"3250 Ocean Park Blvd, Santa Monica, CA 90405"}}]}
  it("is one blank, sent as Meta's example writes it", () => {
    expect(keys(place)).toEqual([["header.location", "location"]]);
    expect(templateType(approved(place))).toBe("LOCATION");
    expect(metaTemplateParameters(place, { "header.location": { latitude: 34.018818, longitude: -118.467087, name: "Lucky Shrub - Santa Monica", address: "3250 Ocean Park Blvd, Santa Monica, CA 90405" } })).toEqual([
      // The same shape; the numbers are written with six decimals here (the example's 17 digits are how its own software printed them).
      { type: "header", parameters: [{ type: "location", location: { latitude: "34.018818", longitude: "-118.467087", name: "Lucky Shrub - Santa Monica", address: "3250 Ocean Park Blvd, Santa Monica, CA 90405" } }] },
    ]);
  });
  it("needs a latitude and a longitude; the person's own place only with the switch on", () => {
    const setting = { source: "location", location: { latitude: 12.9716, longitude: 77.5946, name: "City campus" } };
    const locked = blankRules({ components: place, variables: { "header.location": { ...setting, editable: false } } });
    expect([locked[0].hasDefault, locked[0].ready, setupState({ components: place, variables: {} })]).toEqual([true, true, "NEEDS_SETUP"]);
    expect(valuesFromPerson(locked, {}, new Set(), {})).toMatchObject({ values: { "header.location": { latitude: 12.9716, longitude: 77.5946, name: "City campus" } }, sources: { "header.location": "location" } });
    expect(valuesFromPerson(locked, {}, new Set(), { "header.location": JSON.stringify({ latitude: 1, longitude: 2 }) })).toEqual({ refusal: "BLANK_LOCKED", key: "header.location" });
    const open = blankRules({ components: place, variables: { "header.location": { ...setting, editable: true } } });
    expect(valuesFromPerson(open, {}, new Set(), { "header.location": JSON.stringify({ latitude: "13.08", longitude: "80.27", name: "Chennai office" }) })).toMatchObject({ values: { "header.location": { latitude: 13.08, longitude: 80.27, name: "Chennai office" } }, sources: { "header.location": "typed" } });
    for (const bad of ["", "{}", JSON.stringify({ latitude: "", longitude: "" }), JSON.stringify({ latitude: 95, longitude: 10 }), "Chennai"]) expect(valuesFromPerson(open, {}, new Set(), { "header.location": bad })).toEqual({ refusal: "FIELDS_REQUIRED", key: "header.location" });
    expect(renderTemplate(place, { "header.location": setting.location }).location).toEqual({ name: "City campus", address: null, point: "12.9716, 77.5946" });
    expect(missingTemplateValues(place, {}).map((field) => field.key)).toEqual(["header.location"]);
  });
});

describe("a coupon code to copy", () => {
  const coupon: TemplateComponent[] = [body, { type: "BUTTONS", buttons: [{ type: "COPY_CODE", example: "WINTER25" }, { type: "QUICK_REPLY", text: "Not now" }] }];
  // Meta: {"type":"button","sub_type":"copy_code","index":0,"parameters":[{"type":"coupon_code","coupon_code":"<COUPON_CODE>"}]}
  it("is a blank like any other, up to 20 characters", () => {
    expect(templateFields(coupon).at(-1)).toEqual({ key: "button.0", label: "Coupon code", maxLength: 20 });
    expect(templateType(approved(coupon))).toBe("COUPON");
    expect(templateBlockedReason(approved(coupon))).toBeNull();
    expect(metaTemplateParameters(coupon, { "body.1": "Asha", "body.2": "Saturday", "button.0": "WINTER25" }).at(-1)).toEqual({ type: "button", sub_type: "copy_code", index: 0, parameters: [{ type: "coupon_code", coupon_code: "WINTER25" }] });
    expect(renderTemplate(coupon, {}).buttons).toEqual(["Copy offer code", "Not now"]);
    const long = { "body.1": "Asha", "body.2": "Saturday", "button.0": "X".repeat(21) };
    expect(tooLongTemplateValues(coupon, long).map((field) => field.key)).toEqual(["button.0"]);
    expect(missingTemplateValues(coupon, long).map((field) => field.key)).toEqual(["button.0"]);
    expect(() => templateMessageParts("t", "m", { name: "c", language: "en", category: "MARKETING", components: coupon }, long)).toThrow("VALUE_TOO_LONG");
    const rules = blankRules({ components: coupon, variables: { "body.1": { source: "text", value: "A", editable: false }, "body.2": { source: "text", value: "B", editable: false }, "button.0": { source: "lead.coupon", editable: true } } });
    expect(valuesFromPerson(rules, { "lead.coupon": "SAVE10" }, new Set(), { "button.0": "X".repeat(21) })).toEqual({ refusal: "VALUE_TOO_LONG", key: "button.0" });
    expect(valuesFromPerson(rules, { "lead.coupon": "SAVE10" }, new Set(), { "button.0": "SAVE10" })).toMatchObject({ values: { "button.0": "SAVE10" }, sources: { "button.0": "lead.coupon" } });
    expect(valuesFromPerson(rules, { "lead.coupon": "SAVE10" }, new Set(), { "button.0": "MINE5" })).toMatchObject({ sources: { "button.0": "typed" } });
  });
});

describe("a limited-time offer", () => {
  const offer: TemplateComponent[] = [
    { type: "HEADER", format: "IMAGE" }, { type: "BODY", text: "Good news, {{1}}! Use code {{2}}." }, { type: "LIMITED_TIME_OFFER", limited_time_offer: { text: "Expiring offer!", has_expiration: true } },
    { type: "BUTTONS", buttons: [{ type: "COPY_CODE", example: "CARIBE25" }, { type: "URL", text: "Book now!", url: "https://example.com/offers?code={{1}}" }] },
  ];
  const values = { "header.media": file("beach.jpg"), "body.1": "Pablo", "body.2": "CARIBE25", "offer.expiry": "1209600000000", "button.0": "CARIBE25", "button.1": "n3mtql" };

  // Meta: [{"type":"header","parameters":[{"type":"image","image":{"id":"1602186516975000"}}]},
  //  {"type":"body","parameters":[{"type":"text","text":"Pablo"},{"type":"text","text":"CARIBE25"}]},
  //  {"type":"limited_time_offer","parameters":[{"type":"limited_time_offer","limited_time_offer":{"expiration_time_ms":1209600000}}]},
  //  {"type":"button","sub_type":"copy_code","index":0,"parameters":[{"type":"coupon_code","coupon_code":"CARIBE25"}]},
  //  {"type":"button","sub_type":"url","index":1,"parameters":[{"type":"text","text":"n3mtql"}]}]
  it("is sent as Meta's example writes it, with the end as a moment", () => {
    expect(keys(offer)).toEqual([["header.media", "file"], ["body.1", "text"], ["body.2", "text"], ["offer.expiry", "expiry"], ["button.0", "text"], ["button.1", "text"]]);
    expect(templateFields(offer).find((field) => field.key === "button.0")?.maxLength).toBe(15);
    expect(templateType(approved(offer))).toBe("OFFER");
    expect(sendComponents(metaTemplateParameters(offer, values), { "header.media": "1602186516975000" }, 0)).toEqual([
      { type: "header", parameters: [{ type: "image", image: { id: "1602186516975000" } }] },
      { type: "body", parameters: [{ type: "text", text: "Pablo" }, { type: "text", text: "CARIBE25" }] },
      { type: "limited_time_offer", parameters: [{ type: "limited_time_offer", limited_time_offer: { expiration_time_ms: 1209600000000 } }] },
      { type: "button", sub_type: "copy_code", index: 0, parameters: [{ type: "coupon_code", coupon_code: "CARIBE25" }] },
      { type: "button", sub_type: "url", index: 1, parameters: [{ type: "text", text: "n3mtql" }] },
    ]);
  });

  it("ends some time after sending, or at a date and time in the workspace's time zone", () => {
    expect([parseExpiry("after:48h"), parseExpiry("after:3d"), parseExpiry("at:2027-01-05T18:00")]).toEqual([{ after: 172_800_000 }, { after: 259_200_000 }, { at: { year: 2027, month: 1, day: 5, hour: 18, minute: 0 } }]);
    for (const bad of ["", "after:0h", "after:91d", "after:5w", "at:2027-13-05T18:00", "tomorrow", "at:"]) expect(parseExpiry(bad)).toBeNull();
    expect([expiryWords("after:48h"), expiryWords("after:5h"), expiryWords("at:2027-01-05T18:00"), expiryWords("+172800000")]).toEqual(["2 days after it is sent", "5 hours after it is sent", "5 Jan 2027, 18:00", "2 days after it is sent"]);
    const now = Date.parse("2027-01-01T00:00:00Z");
    // 18:00 in Kolkata is 12:30 in UTC.
    expect(offerEnd("at:2027-01-05T18:00", "Asia/Kolkata", now)).toBe(String(Date.parse("2027-01-05T12:30:00Z")));
    expect(offerEnd("after:48h", "Asia/Kolkata", now)).toBe("+172800000");
    // A date and time that has passed fills nothing: the message isn't made.
    expect(offerEnd("at:2026-12-31T23:00", "Asia/Kolkata", now)).toBe("");
    // "After sending" is counted from the moment the message really goes.
    const stored = metaTemplateParameters(offer, { ...values, "offer.expiry": "+172800000" });
    expect((stored[2].parameters as Array<{ limited_time_offer: unknown }>)[0].limited_time_offer).toEqual({ expiration_time_ms: "+172800000" });
    expect(offerEndsAt(stored, 1_000)).toBe(172_801_000);
    expect((sendComponents(stored, { "header.media": "m" }, 1_000)![2] as { parameters: Array<{ limited_time_offer: unknown }> }).parameters[0].limited_time_offer).toEqual({ expiration_time_ms: 172_801_000 });
  });

  it("uses the admin's default; a person sets another end only with the switch on; a passed end sends nothing", () => {
    const base = { "header.media": { source: "file", file: file("beach.jpg"), editable: false }, "body.1": { source: "lead.firstName", editable: false }, "body.2": { source: "text", value: "CARIBE25", editable: false }, "button.0": { source: "text", value: "CARIBE25", editable: false }, "button.1": { source: "text", value: "n3mtql", editable: false } };
    expect(setupState({ components: offer, variables: base })).toBe("NEEDS_SETUP");
    const locked = blankRules({ components: offer, variables: { ...base, "offer.expiry": { source: "after", value: "48h", editable: false } } });
    expect(valuesFromDefaults(locked, { "lead.firstName": "Pablo" })["offer.expiry"]).toBe("after:48h");
    expect(valuesFromPerson(locked, { "lead.firstName": "Pablo" }, new Set(), { "offer.expiry": "after:1h" })).toEqual({ refusal: "BLANK_LOCKED", key: "offer.expiry" });
    const open = blankRules({ components: offer, variables: { ...base, "offer.expiry": { source: "at", value: "2027-01-05T18:00", editable: true } } });
    expect(valuesFromPerson(open, { "lead.firstName": "Pablo" }, new Set(), { "offer.expiry": "after:1h" })).toMatchObject({ values: { "offer.expiry": "after:1h" }, sources: { "offer.expiry": "typed" } });
    expect(valuesFromPerson(open, { "lead.firstName": "Pablo" }, new Set(), { "offer.expiry": "soon" })).toEqual({ refusal: "FIELDS_REQUIRED", key: "offer.expiry" });
    // A queued message whose offer has ended meanwhile is closed with that reason, not sent.
    const message = { id: "m", templateId: "t", templateSnapshot: { name: "offer", language: "en", components: metaTemplateParameters(offer, values), files: { "header.media": { ...file("beach.jpg"), shared: true } } } };
    expect(templateToSend("tenant", message, {}, "number-1", 1_209_600_000_000 - 10_000)).toBe("OFFER_ENDED");
    expect(templateToSend("tenant", message, {}, "number-1", 1_209_600_000_000 - 3_600_000)).toMatchObject({ files: [{ key: "header.media", mediaId: null }] });
    expect([SEND_ERRORS.OFFER_ENDED, CAMPAIGN_HOLDS.OFFER_ENDED, CAMPAIGN_REFUSALS.WHATSAPP_CAMPAIGN_OFFER_ENDED[0]].every((text) => /end time/.test(text))).toBe(true);
    expect(renderTemplate(offer, { ...values, "offer.expiry": "after:48h" }).offer).toEqual({ text: "Expiring offer!", ends: "2 days after it is sent" });
    // An offer without an end time has no such blank and sends no such part.
    const endless = [body, { type: "LIMITED_TIME_OFFER", limited_time_offer: { text: "While stocks last", has_expiration: false } }, { type: "BUTTONS", buttons: [{ type: "URL", text: "Shop", url: "https://example.com/shop" }] }];
    expect(keys(endless).map(([key]) => key)).toEqual(["body.1", "body.2"]);
    expect(metaTemplateParameters(endless, { "body.1": "A", "body.2": "B" })).toEqual([{ type: "body", parameters: [{ type: "text", text: "A" }, { type: "text", text: "B" }] }]);
  });
});

describe("a form button (a WhatsApp Flow)", () => {
  const flow = (action?: string): TemplateComponent[] => [{ type: "BODY", text: "Tell us about you." }, { type: "BUTTONS", buttons: [{ type: "FLOW", text: "Open the form", flow_id: "123", ...(action ? { flow_action: action } : {}), navigate_screen: "WELCOME" }] }];
  // Meta: {"type":"button","sub_type":"flow","index":"0","parameters":[{"type":"action","action":{"flow_token":"FLOW_TOKEN"}}]} (token optional, default "unused")
  it("is sent without data when the form needs none from us", () => {
    expect(templateBlockedReason(approved(flow(), "UTILITY"))).toBeNull();
    expect(templateBlockedReason(approved(flow("navigate"), "UTILITY"))).toBeNull();
    expect(templateType(approved(flow()))).toBe("FLOW");
    expect(templateFields(flow())).toEqual([]);
    expect(metaTemplateParameters(flow(), {})).toEqual([{ type: "button", sub_type: "flow", index: "0", parameters: [{ type: "action", action: { flow_token: "unused" } }] }]);
  });
  it("says so on the template when the form asks a server for its data", () => {
    expect(templateBlockedReason(approved(flow("data_exchange"), "UTILITY"))).toBe(FLOW_DATA_REASON);
    expect(templateBlockedReason(approved(flow("DATA_EXCHANGE"), "UTILITY"), "automation")).toBe(FLOW_DATA_REASON);
  });
  it("a customer's answer comes back as words, not as raw data", () => {
    const message = (extra: Record<string, unknown>) => parseMetaWebhook({ object: "whatsapp_business_account", entry: [{ id: "waba", changes: [{ field: "messages", value: { metadata: { phone_number_id: "1" }, contacts: [{ wa_id: "919876543210", profile: { name: "Asha" } }], messages: [{ from: "919876543210", id: "wamid.x", timestamp: "1750091045", ...extra }] } }] }] }).events[0].event;
    expect(message({ type: "interactive", interactive: { type: "nfm_reply", nfm_reply: { name: "flow", body: "Sent", response_json: "{\"flow_token\": \"unused\", \"city\": \"Pune\"}" } } })).toMatchObject({ kind: "REPLY", body: "Submitted a form" });
    expect(message({ type: "button", button: { payload: "Not now", text: "Not now" } })).toMatchObject({ kind: "REPLY", body: "Not now" });
  });
});

describe("cards to swipe (a carousel)", () => {
  const card = (text: string, format = "IMAGE"): { components: TemplateComponent[] } => ({ components: [{ type: "HEADER", format }, { type: "BODY", text }, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Tell me more" }, { type: "URL", text: "Buy", url: "https://example.com/p/{{1}}" }] }] });
  const carousel: TemplateComponent[] = [{ type: "BODY", text: "Rare succulents for you, {{1}}." }, { type: "CAROUSEL", cards: [card("Blue Elf, {{1}} off."), card("Buddha, {{1}} off.")] }];
  const values = {
    "body.1": "Pablo", "card.0.header.media": file("elf.jpg"), "card.0.body.1": "15%", "card.0.button.1": "blue-elf", "card.1.header.media": file("buddha.jpg"), "card.1.body.1": "20%", "card.1.button.1": "buddha",
  };

  it("has each card's file and blanks, card by card", () => {
    expect(keys(carousel)).toEqual([
      ["body.1", "text"], ["card.0.header.media", "file"], ["card.0.body.1", "text"], ["card.0.button.1", "text"], ["card.1.header.media", "file"], ["card.1.body.1", "text"], ["card.1.button.1", "text"],
    ]);
    expect(templateFields(carousel).filter((field) => field.card === 1).map((field) => field.label)).toEqual(["Card 2: picture", "Card 2: blank 1", "Card 2 link: Buy"]);
    expect([templateType(approved(carousel)), templateBlockedReason(approved(carousel))]).toEqual(["CAROUSEL", null]);
  });

  // Meta: [{"type":"body","parameters":[{"type":"text","text":"<VAR_1>"}]},{"type":"carousel","cards":[{"card_index":0,"components":[
  //  {"type":"header","parameters":[{"type":"image","image":{"id":"<MEDIA_ID>"}}]},{"type":"body","parameters":[{"type":"text","text":"<CARD_VAR_1>"}]},
  //  {"type":"button","sub_type":"quick_reply","index":0,"parameters":[{"type":"payload","payload":"<PAYLOAD>"}]},   (the payload is optional: not sent)
  //  {"type":"button","sub_type":"url","index":1,"parameters":[{"type":"text","text":"<URL_VAR>"}]}]}]}]
  it("is sent with every card, each with its file and values", () => {
    expect(sendComponents(metaTemplateParameters(carousel, values), { "card.0.header.media": "111", "card.1.header.media": "222" }, 0)).toEqual([
      { type: "body", parameters: [{ type: "text", text: "Pablo" }] },
      { type: "carousel", cards: [
        { card_index: 0, components: [{ type: "header", parameters: [{ type: "image", image: { id: "111" } }] }, { type: "body", parameters: [{ type: "text", text: "15%" }] }, { type: "button", sub_type: "url", index: 1, parameters: [{ type: "text", text: "blue-elf" }] }] },
        { card_index: 1, components: [{ type: "header", parameters: [{ type: "image", image: { id: "222" } }] }, { type: "body", parameters: [{ type: "text", text: "20%" }] }, { type: "button", sub_type: "url", index: 1, parameters: [{ type: "text", text: "buddha" }] }] },
      ] },
    ]);
    expect(fileRefs(metaTemplateParameters(carousel, values))).toEqual(["card.0.header.media", "card.1.header.media"]);
    // One card's file missing: not sent.
    expect(sendComponents(metaTemplateParameters(carousel, values), { "card.0.header.media": "111" }, 0)).toBeNull();
    expect(missingTemplateValues(carousel, { ...values, "card.1.header.media": "" }).map((field) => field.key)).toEqual(["card.1.header.media"]);
  });

  it("previews as a row of cards, and the chat gets the same without any storage key", () => {
    expect(renderTemplate(carousel, values).cards).toEqual([
      { media: { kind: "IMAGE", name: "elf.jpg" }, body: "Blue Elf, 15% off.", buttons: ["Tell me more", "Buy"] }, { media: { kind: "IMAGE", name: "buddha.jpg" }, body: "Buddha, 20% off.", buttons: ["Tell me more", "Buy"] },
    ]);
    const { snapshot, body: text } = templateMessageParts("t", "m", { name: "plants", language: "en", category: "MARKETING", components: carousel }, values);
    expect(text).toBe("Rare succulents for you, Pablo.");
    const shown = shownTemplate(snapshot, (words) => words.replace("Buddha", "•••••"));
    expect(shown?.cards?.map((item) => [item.media?.key, item.media?.name, item.body])).toEqual([["card.0.header.media", "elf.jpg", "Blue Elf, 15% off."], ["card.1.header.media", "buddha.jpg", "•••••, 20% off."]]);
    expect(JSON.stringify(shown)).not.toContain("storageKey");
  });

  it("keeps the safe answer for cards it doesn't know", () => {
    expect(templateBlockedReason(approved([carousel[0], { type: "CAROUSEL", cards: [card("A"), { components: [{ type: "HEADER", format: "PRODUCT" }, { type: "BUTTONS", buttons: [{ type: "SPM", text: "View" }] }] }] }]))).toBe(CATALOGUE_REASON);
    expect(templateBlockedReason(approved([carousel[0], { type: "CAROUSEL", cards: [{ components: [{ type: "BODY", text: "No picture" }] }] }]))).toMatch(/cards have a part/);
    expect(templateBlockedReason(approved([carousel[0], { type: "CAROUSEL", cards: [{ components: [{ type: "HEADER", format: "IMAGE" }, { type: "BUTTONS", buttons: [{ type: "COPY_CODE" }] }] }] }]))).toMatch(/cards have a part/);
  });
});

describe("a login code", () => {
  // As Meta returns one made with a "copy code" button: its own text, and a link button that carries the code.
  const login: TemplateComponent[] = [
    { type: "BODY", text: "*{{1}}* is your verification code. For your security, do not share this code.", add_security_recommendation: true },
    { type: "FOOTER", text: "This code expires in 5 minutes.", code_expiration_minutes: 5 },
    { type: "BUTTONS", buttons: [{ type: "URL", text: "Copy code", url: "https://www.whatsapp.com/otp/code/?otp_type=COPY_CODE&code=otp{{1}}" }] },
  ];
  const template = approved(login, "AUTHENTICATION");

  it("is known by its category or by its parts, and has one blank: the code", () => {
    expect([isLoginCodeTemplate(template), isLoginCodeTemplate(approved(login, "UTILITY")), isLoginCodeTemplate(approved([body], "UTILITY")), isLoginCodeTemplate(approved([{ type: "BODY" }, { type: "BUTTONS", buttons: [{ type: "OTP", otp_type: "COPY_CODE" }] }], "UTILITY"))]).toEqual([true, true, false, true]);
    expect(templateFields(login, "AUTHENTICATION")).toEqual([{ key: "code", label: "Login code", kind: "code", maxLength: 15 }]);
    expect(templateType(template)).toBe("CODE");
    expect(setupState({ components: login, category: "AUTHENTICATION", variables: {} })).toBe("READY");
  });

  it("is never offered in a chat or a campaign, only to an automation", () => {
    expect([templateBlockedReason(template), templateBlockedReason(template, "chat"), templateBlockedReason(template, "campaign"), templateBlockedReason(template, "automation")]).toEqual([LOGIN_CODE_REASON, LOGIN_CODE_REASON, LOGIN_CODE_REASON, null]);
    // A person can never fill it, whatever a request carries.
    const rules = blankRules({ components: login, category: "AUTHENTICATION", variables: { code: { source: "text", value: "123456", editable: true } } });
    expect(rules[0]).toMatchObject({ kind: "code", editable: false });
    expect(valuesFromPerson(rules, {}, new Set(), { code: "123456" })).toEqual({ refusal: "TEMPLATE_NOT_SET_UP", key: "code" });
  });

  // Meta: [{"type":"body","parameters":[{"type":"text","text":"J$FpnYnP"}]},{"type":"button","sub_type":"url","index":"0","parameters":[{"type":"text","text":"J$FpnYnP"}]}]
  it("goes to Meta in the text and in the button, as its example writes it", () => {
    expect(metaTemplateParameters(login, { code: "J$FpnYnP" }, "AUTHENTICATION")).toEqual([
      { type: "body", parameters: [{ type: "text", text: "J$FpnYnP" }] }, { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: "J$FpnYnP" }] },
    ]);
    expect(tooLongTemplateValues(login, { code: "1234567890123456" }, "AUTHENTICATION").map((field) => field.key)).toEqual(["code"]);
    expect(missingTemplateValues(login, {}, "AUTHENTICATION").map((field) => field.key)).toEqual(["code"]);
  });

  it("an automation's step supplies the code from a field or a value", () => {
    const step = { templateId: "t", variables: { code: { source: "lead.login_code" } } };
    expect(whatsAppStepProblem(step, template)).toBeNull();
    expect(whatsAppStepProblem({ templateId: "t" }, template)).toBe("BLANKS_REQUIRED");
    expect(valuesFromDefaults(blankRules({ components: login, category: "AUTHENTICATION", variables: stepSettings(step, template), legacyBlanks: false }), { "lead.login_code": "482913" })).toEqual({ code: "482913" });
  });

  it("is shown as \"Login code sent\": what a browser gets never holds the code", () => {
    // What the message keeps besides the sealed part (sealing is checked on the database, scripts/whatsapp-template-types-smoke.ts).
    const shown = shownTemplate({ name: "login", buttons: ["Copy code"], components: [], values: {}, sources: { code: "lead.login_code" }, shown: { loginCode: true }, sealed: { __enc: "v2:sealed" } });
    expect(shown).toEqual({ name: "login", buttons: ["Copy code"], loginCode: true });
    expect(LOGIN_CODE_SENT).toBe("Login code sent");
    // The settings preview shows Meta's sentence with the blank, never a code.
    expect(renderTemplate(login, {}, "AUTHENTICATION")).toMatchObject({ body: "*{{1}}* is your verification code. For your security, do not share this code.", footer: "This code expires in 5 minutes.", buttons: ["Copy code"] });
  });
});

describe("catalogue and product templates, and anything Meta adds later", () => {
  it("are shown with the reason and never sendable, from anywhere", () => {
    const catalogue = [body, { type: "BUTTONS", buttons: [{ type: "CATALOG", text: "View catalog" }] }];
    const products = [{ type: "HEADER", format: "TEXT", text: "Our picks" }, body, { type: "BUTTONS", buttons: [{ type: "MPM", text: "View items" }] }];
    const single = [{ type: "HEADER", format: "PRODUCT" }, body, { type: "BUTTONS", buttons: [{ type: "SPM", text: "View" }] }];
    for (const components of [catalogue, products, single]) {
      for (const use of ["chat", "campaign", "automation"] as const) expect(templateBlockedReason(approved(components), use)).toBe(CATALOGUE_REASON);
      expect(templateType(approved(components))).toBe("CATALOGUE");
      expect(setupState({ components, variables: {} })).toBe("READY");
      expect(whatsAppStepProblem({ templateId: "t", variables: { "body.1": { source: "lead.name" }, "body.2": { source: "lead.name" } } }, approved(components))).toBe("TEMPLATE_UNAVAILABLE");
    }
    expect(CATALOGUE_REASON).toMatch(/catalogue connected in Meta/);
  });
  it("an unknown part, heading or button keeps the safe answer", () => {
    expect(templateBlockedReason(approved([body, { type: "CALL_PERMISSION_REQUEST" }]))).toMatch(/part the CRM doesn't support yet/);
    expect(templateBlockedReason(approved([{ type: "HEADER", format: "GIF" }, body]))).toMatch(/heading the CRM doesn't support yet/);
    expect(templateBlockedReason(approved([body, { type: "BUTTONS", buttons: [{ type: "ORDER_DETAILS", text: "Pay" }] }]))).toMatch(/button the CRM doesn't support yet/);
    expect(templateBlockedReason(approved([{ type: "HEADER", format: "IMAGE" }]))).toMatch(/no text/);
    // A call button needs nothing from us.
    expect(templateBlockedReason(approved([body, { type: "BUTTONS", buttons: [{ type: "VOICE_CALL", text: "Call now" }] }]))).toBeNull();
    expect(metaTemplateParameters([body, { type: "BUTTONS", buttons: [{ type: "VOICE_CALL", text: "Call now" }, { type: "QUICK_REPLY", text: "Later" }, { type: "PHONE_NUMBER", text: "Ring", phone_number: "+911234567890" }] }], { "body.1": "A", "body.2": "B" }))
      .toEqual([{ type: "body", parameters: [{ type: "text", text: "A" }, { type: "text", text: "B" }] }]);
  });
});

describe("an automation step with a template whose heading has a file", () => {
  const picture: TemplateComponent[] = [{ type: "HEADER", format: "IMAGE" }, body];
  const step = { templateId: "t", variables: { "body.1": { source: "lead.firstName" }, "body.2": { source: "text", value: "Saturday" } } };
  it("uses the template's own file, and can't go live before it is set", () => {
    expect(whatsAppStepProblem(step, approved(picture))).toBe("TEMPLATE_NOT_SET_UP");
    expect(WHATSAPP_STEP_PROBLEMS.TEMPLATE_NOT_SET_UP).toMatch(/Settings › WhatsApp › Templates/);
    const ready = { ...approved(picture), variables: { "header.media": { source: "file", file: file("open-day.jpg"), editable: false } } };
    expect(whatsAppStepProblem(step, ready)).toBeNull();
    const settings = stepSettings(step, ready);
    expect(valuesFromDefaults(blankRules({ components: picture, variables: settings, legacyBlanks: false }), { "lead.firstName": "Asha" })).toEqual({ "header.media": file("open-day.jpg"), "body.1": "Asha", "body.2": "Saturday" });
    // The step can't put its own file or text in the file's place.
    expect(stepSettings({ ...step, variables: { ...step.variables, "header.media": { source: "text", value: "x" } } }, ready)["header.media"]).toMatchObject({ source: "file" });
  });
});
