import { describe, expect, it } from "vitest";
import { parseMetaWebhook, readWebhookBody, templateStatusOf } from "@/lib/whatsapp/meta-events";
import { DEAD_TOKEN_PAUSE_MS, isStopRequest, leadChatFor, makesLead, metaErrorCode, nextStatus, optOutRequest, replyWindow, sendErrorMessage, TIMELINE_STATUS, tokenKnownDead } from "@/lib/whatsapp/rules";
import { metaTemplateParameters, missingTemplateValues, renderTemplate, templateBlockedReason, templateFields } from "@/lib/whatsapp/templates";

const USER = "IN.13491208655302741918";
const webhook = (value: Record<string, unknown>, field = "messages") => ({ object: "whatsapp_business_account", entry: [{ id: "waba-1", changes: [{ field, value: { messaging_product: "whatsapp", metadata: { display_phone_number: "918000000000", phone_number_id: "num-1" }, ...value } }] }] });
const only = (value: Record<string, unknown>, field?: string) => parseMetaWebhook(webhook(value, field)).events.map((item) => item.event);

describe("a message's entry on the lead's timeline", () => {
  it("has one word for each status, and \"Sent\" for a message Meta has accepted", () => {
    expect([TIMELINE_STATUS.ACCEPTED, TIMELINE_STATUS.SENT, TIMELINE_STATUS.DELIVERED, TIMELINE_STATUS.READ, TIMELINE_STATUS.RECEIVED, TIMELINE_STATUS.FAILED])
      .toEqual(["Sent", "Sent", "Delivered", "Read", "Received", "Not delivered"]);
    // The words go into SQL as they are.
    expect(Object.values(TIMELINE_STATUS).every((word) => /^[A-Za-z ]+$/.test(word))).toBe(true);
  });
});

describe("the 24-hour reply window", () => {
  const now = new Date("2026-12-22T12:00:00Z");
  it("runs from the customer's last message, to the second", () => {
    expect(replyWindow("2026-12-21T12:00:01Z", now)).toMatchObject({ open: true, msLeft: 1000, closesAt: "2026-12-22T12:00:01.000Z" });
    expect(replyWindow("2026-12-21T12:00:00Z", now)).toMatchObject({ open: false, msLeft: 0 });
    expect(replyWindow(null, now)).toEqual({ open: false, closesAt: null, msLeft: 0 });
  });
});

describe("delivery status", () => {
  it("only moves forward, whatever order Meta's updates arrive in", () => {
    expect(nextStatus("ACCEPTED", "READ")).toBe("READ");
    expect(nextStatus("READ", "DELIVERED")).toBe("READ");
    expect(nextStatus("DELIVERED", "SENT")).toBe("DELIVERED");
    expect(nextStatus("UNKNOWN", "SENT")).toBe("SENT"); // the answer we never got
    expect(nextStatus("SENT", "FAILED")).toBe("FAILED");
    expect(nextStatus("READ", "FAILED")).toBe("READ");
    expect(nextStatus("FAILED", "DELIVERED")).toBe("DELIVERED");
    expect(nextStatus("RECEIVED", "READ")).toBe("RECEIVED");
  });
});

describe("reading Meta's events", () => {
  it("a text from a customer with a phone number", () => {
    const [event] = only({ contacts: [{ wa_id: "919876543210", user_id: USER, profile: { name: "Asha" } }], messages: [{ id: "wamid.1", from: "919876543210", from_user_id: USER, timestamp: "1797292800", type: "text", text: { body: "Hello" }, context: { id: "wamid.0" } }] });
    expect(event).toEqual({ type: "MESSAGE", numberId: "num-1", contact: { userId: USER, phone: "+919876543210", name: "Asha", username: null }, providerId: "wamid.1", at: new Date(1797292800000), kind: "TEXT", body: "Hello", replyTo: "wamid.0", media: null });
  });

  it("a customer with a username and no phone number", () => {
    const [event] = only({ contacts: [{ user_id: USER, profile: { name: "Ravi", username: "@ravi" } }], messages: [{ id: "wamid.2", from_user_id: USER, timestamp: "1797292800", type: "text", text: { body: "Hi" } }] });
    expect(event).toMatchObject({ contact: { userId: USER, phone: null, name: "Ravi", username: "@ravi" } });
  });

  it("matches each message to its own customer, never by position", () => {
    const events = only({
      contacts: [{ wa_id: "911111111111", user_id: "IN.1", profile: { name: "One" } }, { wa_id: "912222222222", user_id: "IN.2", profile: { name: "Two" } }],
      messages: [{ id: "b", from: "912222222222", from_user_id: "IN.2", timestamp: "1", type: "text", text: { body: "b" } }, { id: "a", from: "911111111111", from_user_id: "IN.1", timestamp: "1", type: "text", text: { body: "a" } }],
    });
    expect(events.map((event) => (event as any).contact.name)).toEqual(["Two", "One"]);
  });

  it("files, answers to buttons, places, shared contacts, reactions and unknown kinds", () => {
    const person = { from: "919876543210", timestamp: "1" };
    const events = only({ messages: [
      { ...person, id: "1", type: "document", document: { id: "file-1", mime_type: "application/pdf", filename: "marks.pdf", caption: "My marks" } },
      { ...person, id: "2", type: "button", button: { text: "Call me", payload: "x" } },
      { ...person, id: "3", type: "interactive", interactive: { type: "list_reply", list_reply: { id: "x", title: "MBA" } } },
      { ...person, id: "4", type: "location", location: { latitude: 12.97, longitude: 77.59, name: "Campus" } },
      { ...person, id: "5", type: "contacts", contacts: [{ name: { formatted_name: "Papa" }, phones: [{ phone: "+91 98" }] }] },
      { ...person, id: "6", type: "reaction", reaction: { message_id: "wamid.0", emoji: "👍" } },
      { ...person, id: "7", type: "order", order: {} },
    ] }) as any[];
    expect(events.map((event) => [event.kind, event.body])).toEqual([["DOCUMENT", "My marks"], ["REPLY", "Call me"], ["REPLY", "MBA"], ["LOCATION", "Campus · 12.97, 77.59"], ["CONTACTS", "Papa +91 98"], ["REACTION", "👍"], ["UNSUPPORTED", null]]);
    expect(events[0].media).toEqual({ providerId: "file-1", mimeType: "application/pdf", fileName: "marks.pdf" });
    expect(events[5].replyTo).toBe("wamid.0");
  });

  it("delivery updates with our own reference, the price and the failure", () => {
    const events = only({ statuses: [
      { id: "wamid.9", status: "delivered", timestamp: "1797292800", recipient_id: "919876543210", biz_opaque_callback_data: "msg_1", pricing: { billable: true, category: "utility", type: "regular", pricing_model: "PMP" } },
      { id: "wamid.8", status: "failed", timestamp: "1797292800", errors: [{ code: 131047, title: "Re-engagement message" }] },
      { id: "wamid.7", status: "something_new", timestamp: "1" },
    ] }) as any[];
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({ status: "DELIVERED", reference: "msg_1", pricing: { billable: true, category: "utility", type: "regular" }, errorCode: null });
    expect(events[1]).toMatchObject({ status: "FAILED", errorCode: 131047 });
  });

  it("a customer who changed number, and template changes", () => {
    expect(only({ messages: [{ id: "x", type: "system", from: "919876543210", timestamp: "1", system: { type: "user_changed_number", wa_id: "919999999999", user_id: "IN.new", previous_user_id: USER } }] }))
      .toEqual([{ type: "CONTACT_CHANGED", numberId: "num-1", previousUserId: USER, previousPhone: "+919876543210", contact: { userId: "IN.new", phone: "+919999999999", name: null, username: null } }]);
    expect(only({ event: "PAUSED", message_template_name: "fee_reminder", message_template_language: "en" }, "message_template_status_update")).toEqual([{ type: "TEMPLATE_STATUS", name: "fee_reminder", language: "en", status: "PAUSED" }]);
  });

  it("ignores anything that isn't a WhatsApp event, without throwing", () => {
    for (const body of [null, 5, [], {}, { object: "page", entry: [{ id: "1" }] }, { object: "whatsapp_business_account", entry: "x" }, webhook({ messages: [{ id: "no-sender", type: "text" }, null, 7] })]) expect(parseMetaWebhook(body).events).toEqual([]);
  });
});

describe("templates", () => {
  const components = [
    { type: "HEADER", format: "TEXT", text: "Hello {{1}}" },
    { type: "BODY", text: "Your {{2}} form is due on {{1}}. Pay for {{2}} now." },
    { type: "FOOTER", text: "Unnati Vidya" },
    { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Call me" }, { type: "URL", text: "Pay", url: "https://pay.example/{{1}}" }] },
  ];
  const values = { "header.1": "Asha", "body.1": "5 Jan", "body.2": "MBA\nform", "button.1": "abc" };

  it("finds every blank once and shows the message filled in", () => {
    expect(templateFields(components).map((field) => field.key)).toEqual(["header.1", "body.2", "body.1", "button.1"]);
    expect(renderTemplate(components, values)).toEqual({ header: "Hello Asha", body: "Your MBA form form is due on 5 Jan. Pay for MBA form now.", footer: "Unnati Vidya", buttons: ["Call me", "Pay"] });
    expect(missingTemplateValues(components, { ...values, "body.1": "  " }).map((field) => field.key)).toEqual(["body.1"]);
  });

  it("builds what Meta expects: numbered blanks in number order, link endings on their button", () => {
    expect(metaTemplateParameters(components, values)).toEqual([
      { type: "header", parameters: [{ type: "text", text: "Asha" }] },
      { type: "body", parameters: [{ type: "text", text: "5 Jan" }, { type: "text", text: "MBA form" }] },
      { type: "button", sub_type: "url", index: "1", parameters: [{ type: "text", text: "abc" }] },
    ]);
    expect(metaTemplateParameters([{ type: "BODY", text: "Hi {{first_name}}" }], { "body.first_name": "Asha" })).toEqual([{ type: "body", parameters: [{ type: "text", parameter_name: "first_name", text: "Asha" }] }]);
    expect(metaTemplateParameters([{ type: "BODY", text: "Hi" }], {})).toEqual([]);
  });

  it("says why a template can't be used", () => {
    const ok = { status: "APPROVED", category: "UTILITY", components };
    expect(templateBlockedReason(ok)).toBeNull();
    expect(templateBlockedReason({ ...ok, status: "PAUSED" })).toMatch(/paused/);
    // W15 (25 Dec 2026): a login code goes only from an automation; a picture on top and a form button can be sent.
    expect(templateBlockedReason({ ...ok, category: "AUTHENTICATION" })).toMatch(/only by an automation/);
    expect(templateBlockedReason({ ...ok, components: [{ type: "HEADER", format: "IMAGE" }, ...components.slice(1)] })).toBeNull();
    expect(templateBlockedReason({ ...ok, components: [{ type: "HEADER", format: "GIF" }, ...components.slice(1)] })).toMatch(/heading/);
    expect(templateBlockedReason({ ...ok, components: [components[1], { type: "BUTTONS", buttons: [{ type: "FLOW", text: "Fill" }] }] })).toBeNull();
    expect(templateBlockedReason({ ...ok, components: [components[1], { type: "BUTTONS", buttons: [{ type: "ORDER_DETAILS", text: "Pay" }] }] })).toMatch(/button/);
  });

  it("doesn't offer a template with a part the CRM can't fill: Meta would refuse it when sent", () => {
    const ok = { status: "APPROVED", category: "MARKETING", components };
    // W15: a carousel and a limited-time offer can be sent when their parts are known (tests/whatsapp-template-types.test.ts).
    expect(templateBlockedReason({ ...ok, components: [components[1], { type: "CAROUSEL" }] })).toMatch(/cards can't be read/);
    expect(templateBlockedReason({ ...ok, components: [components[1], { type: "limited_time_offer" }] })).toBeNull();
    expect(templateBlockedReason({ ...ok, components: [components[1], { type: "SOMETHING_NEW" }] })).toMatch(/doesn't support yet/);
  });
});

describe("stopping and errors", () => {
  it("recognises a stop request on its own only", () => {
    for (const word of ["STOP", " stop. ", "Unsubscribe", "opt out", "बंद करो"]) expect(isStopRequest(word), word).toBe(true);
    for (const word of ["Please don't stop", "stop by tomorrow", "", null]) expect(isStopRequest(word)).toBe(false);
  });
  it("turns Meta's codes into words an agent can act on", () => {
    expect(metaErrorCode(131047)).toBe("WINDOW_CLOSED");
    expect(metaErrorCode(200)).toBe("PERMISSION_MISSING");
    expect(metaErrorCode(undefined)).toBe("REFUSED");
    expect(sendErrorMessage("WINDOW_CLOSED")).toMatch(/template/);
    expect(sendErrorMessage(null)).toBeNull();
  });
  it("doesn't read a failure without a code as \"sign in again\"", () => {
    // Number(null) is 0, and 0 is Meta's code for a token that stopped working.
    for (const none of [null, undefined, "", " ", "abc", Number.NaN]) expect(metaErrorCode(none), String(none)).toBe("REFUSED");
    expect([metaErrorCode(0), metaErrorCode("190")]).toEqual(["TOKEN_INVALID", "TOKEN_INVALID"]);
    const [failed] = parseMetaWebhook(webhook({ statuses: [{ id: "wamid.8", status: "failed", timestamp: "1" }] })).events.map((item) => item.event) as any[];
    expect(metaErrorCode(failed.errorCode)).toBe("REFUSED");
  });
  it("says what to do when Meta's test number isn't allowed to write to a phone", () => {
    expect(metaErrorCode(131030)).toBe("NOT_ON_TEST_LIST");
    expect(sendErrorMessage("NOT_ON_TEST_LIST")).toMatch(/API Setup/);
  });
  it("takes STOP and START from a tapped button as from typed text", () => {
    const tapped = (message: Record<string, unknown>) => { const [event] = only({ messages: [{ id: "1", from: "919876543210", timestamp: "1", ...message }] }) as any[]; return optOutRequest(event.kind, event.body); };
    expect(tapped({ type: "button", button: { text: "Stop", payload: "x" } })).toBe("STOP");
    expect(tapped({ type: "interactive", interactive: { type: "button_reply", button_reply: { id: "1", title: "START" } } })).toBe("START");
    expect(tapped({ type: "text", text: { body: "stop" } })).toBe("STOP");
    expect(tapped({ type: "button", button: { text: "Call me" } })).toBeNull();
    // A caption, a reaction or a shared contact named "Stop" isn't a request.
    expect([optOutRequest("IMAGE", "stop"), optOutRequest("REACTION", "stop"), optOutRequest("CONTACTS", "Stop")]).toEqual([null, null, null]);
  });
});

describe("the chat a lead's WhatsApp button opens", () => {
  const old = { id: "old", contactPhone: "+919800000001" }, current = { id: "now", contactPhone: "+919800000002" }, byId = { id: "id", contactPhone: null };
  it("is the one with the lead's number as it is now, never one with a number the lead no longer has", () => {
    expect(leadChatFor([old, current], "+919800000002")?.id).toBe("now");
    expect(leadChatFor([old], "+919800000002")).toBeNull();
    expect(leadChatFor([old, byId], "+919800000002")).toBeNull();
    expect(leadChatFor([current], "+91 98000 00002")?.id).toBe("now");
  });
  it("for a lead without a usable number, is only a chat with someone known by their WhatsApp id", () => {
    expect(leadChatFor([old, byId], null)?.id).toBe("id");
    expect(leadChatFor([old], null)).toBeNull();
  });
});

describe("unknown numbers, dead tokens, template updates and bodies that can't be kept", () => {
  it("makes a lead only when the workspace chose that and no lead has the number", () => {
    const chat = { leadId: null, contactPhone: "+919800000001" };
    expect(makesLead("CREATE_LEAD", chat, 0)).toBe(true);
    // Two leads share it (which is why the chat stayed unlinked): a third would be a duplicate.
    expect(makesLead("CREATE_LEAD", chat, 2)).toBe(false);
    expect([makesLead("LIST", chat, 0), makesLead(undefined, chat, 0), makesLead("CREATE_LEAD", { ...chat, leadId: "l1" }, 0), makesLead("CREATE_LEAD", { ...chat, contactPhone: null }, 0)]).toEqual([false, false, false, false]);
  });
  it("stops asking Meta for a while after it refused the token, then lets one send try again", () => {
    const now = new Date("2026-12-24T10:00:00Z");
    const dead = { health: "ERROR", healthCode: "TOKEN_INVALID", checkedAt: new Date(now.getTime() - 60_000) };
    expect(tokenKnownDead(dead, now)).toBe(true);
    expect(tokenKnownDead({ ...dead, checkedAt: new Date(now.getTime() - DEAD_TOKEN_PAUSE_MS - 1) }, now)).toBe(false);
    expect([tokenKnownDead({ ...dead, healthCode: "PAYMENT_REQUIRED" }, now), tokenKnownDead({ ...dead, health: "OK" }, now), tokenKnownDead({ ...dead, checkedAt: null }, now), tokenKnownDead({}, now)]).toEqual([false, false, false, false]);
  });
  it("reads Meta's word for what happened to a template as the status it leaves behind", () => {
    expect([templateStatusOf("REINSTATED"), templateStatusOf("approved"), templateStatusOf("PAUSED"), templateStatusOf("PENDING_DELETION")]).toEqual(["APPROVED", "APPROVED", "PAUSED", "PENDING_DELETION"]);
    // A warning about a template that can still be sent: the status stays as it is.
    expect([templateStatusOf("FLAGGED"), templateStatusOf(""), templateStatusOf("not a word!")]).toEqual([null, null, null]);
    const update = (event: string) => only({ event, message_template_name: "offer", message_template_language: "en" }, "message_template_status_update");
    expect(update("REINSTATED")).toEqual([{ type: "TEMPLATE_STATUS", name: "offer", language: "en", status: "APPROVED" }]);
    expect(update("FLAGGED")).toEqual([]);
  });
  it("keeps a backslash followed by u0000, and drops only what the database can't hold", () => {
    const body = (text: string) => (readWebhookBody(Buffer.from(`{"text":${text}}`))?.payload as { text: string } | undefined)?.text;
    // Typed by a customer: a backslash and the letters u0000. Stripping it from the raw body broke the JSON.
    expect(body(String.raw`"a\\u0000b"`)).toBe(String.raw`a\u0000b`);
    expect(body(String.raw`"a\u0000b"`)).toBe("ab");
    // Half of a character pair: PostgreSQL refuses it in jsonb, and Meta would send the event again for days.
    expect(body(String.raw`"hi \ud83d there"`)).toBe("hi \uFFFD there");
    expect(body(String.raw`"\ude00 hi"`)).toBe("\uFFFD hi");
    expect(body(String.raw`"ok \ud83d\ude00"`)).toBe("ok \u{1F600}");
    expect(JSON.stringify(readWebhookBody(String.raw`{"k\u0000": ["x\u0000", {"y": "\udc00"}], "n": 1, "z": null}`)?.payload)).toBe('{"k":["x",{"y":"\uFFFD"}],"n":1,"z":null}');
  });
  it("says a body isn't readable instead of throwing", () => {
    for (const raw of ["", "not json", "{", "[".repeat(200_000) + "]".repeat(200_000)]) expect(readWebhookBody(Buffer.from(raw)), raw.slice(0, 10)).toBeNull();
  });
});
