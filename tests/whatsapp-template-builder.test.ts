import { createHmac } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

// A window is drawn here as plain markup: the real one waits for a browser.
vi.mock("@/components/common/standard-dialog", () => ({ StandardDialog: ({ title, subtitle, children, actions }: Record<string, React.ReactNode>) => createElement("section", null, title, subtitle, children, actions) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));

import { ConnectDialog } from "@/components/whatsapp/settings/connect-dialog";
import { TemplateBuilderDialog } from "@/components/whatsapp/settings/template-builder-dialog";
import type { Connection } from "@/components/whatsapp/settings/types";
import { WhatsAppError, type WhatsAppErrorCode } from "@/lib/server/whatsapp/access";
import { metaCreateTemplate, metaUploadSample, setMetaHttpForTests, type MetaHttp } from "@/lib/server/whatsapp/meta-client";
import { SAMPLE_FILE_HELP, sampleAccept, sampleFileFits, sampleFileProblem } from "@/lib/whatsapp/files";
import { draftComponents, draftProblems, metaTemplateRequest, renderTemplate, templateFields, type TemplateDraft } from "@/lib/whatsapp/templates";

// A picture, video or file heading in "New template" (owner, 26 Dec 2026). The requests are compared with
// the examples in Meta's documentation as read on 26 Dec 2026, quoted above each test.

const MB = 1024 * 1024;
const draft = (change: Partial<TemplateDraft> = {}): TemplateDraft => ({
  name: "open_day", language: "en_US", category: "MARKETING", headerMedia: "IMAGE", sample: { name: "campus.jpg", size: 2048 },
  body: "Hi {{1}}, our open day is on Saturday.", examples: { "body.1": "Asha" }, ...change,
});
const problems = (change: Partial<TemplateDraft>) => draftProblems(draft(change)).join(" | ");

describe("the draft's heading", () => {
  it("can be none, a text, a picture, a video or a file", () => {
    const header = (change: Partial<TemplateDraft>) => draftComponents(draft(change))[0];
    expect(header({})).toEqual({ type: "HEADER", format: "IMAGE" });
    expect(header({ headerMedia: "VIDEO" })).toEqual({ type: "HEADER", format: "VIDEO" });
    expect(header({ headerMedia: "DOCUMENT" })).toEqual({ type: "HEADER", format: "DOCUMENT" });
    expect(header({ headerMedia: undefined, header: "Open day" })).toEqual({ type: "HEADER", format: "TEXT", text: "Open day" });
    expect(header({ headerMedia: undefined })).toMatchObject({ type: "BODY" });
    // A text typed before the picture was chosen isn't used, and isn't checked either.
    expect(draftComponents(draft({ header: "For {{1}} and {{2}}" })).map((part) => part.type)).toEqual(["HEADER", "BODY"]);
    expect(problems({ header: "For {{1}} and {{2}}" })).toBe("");
    expect(templateFields(draftComponents(draft())).map((field) => field.key)).toEqual(["header.media", "body.1"]);
  });

  it("needs a sample file Meta takes, and says so in plain words", () => {
    expect(problems({})).toBe("");
    expect(problems({ headerMedia: "VIDEO", sample: { name: "tour.mp4", size: 16 * MB } })).toBe("");
    expect(problems({ headerMedia: "DOCUMENT", sample: { name: "Prospectus.PDF", size: 25 * MB } })).toBe("");
    // The example of the heading is its file: no words are asked for it.
    expect(problems({ sample: null })).toBe("Choose a sample picture: Meta reviews the template with it.");
    expect(problems({ headerMedia: "VIDEO", sample: null })).toContain("Choose a sample video");
    expect(problems({ headerMedia: "DOCUMENT", sample: null })).toContain("Choose a sample file");
    expect(problems({ sample: { name: "campus.jpg", size: 5 * MB + 1 } })).toBe("The sample picture can't be used. Meta takes a JPG or PNG picture, up to 5 MB.");
    expect(problems({ sample: { name: "brochure.pdf", size: 10 } })).toContain("a JPG or PNG picture");
    expect(problems({ sample: { name: "campus.webp", size: 10 } })).toContain("a JPG or PNG picture");
    expect(problems({ headerMedia: "VIDEO", sample: { name: "tour.mp4", size: 16 * MB + 1 } })).toContain("an MP4 video, up to 16 MB");
    // Both can be a heading's default file, but Meta's upload for samples doesn't take them.
    expect(problems({ headerMedia: "VIDEO", sample: { name: "tour.3gp", size: 10 } })).toContain("an MP4 video");
    expect(problems({ headerMedia: "DOCUMENT", sample: { name: "fees.docx", size: 10 } })).toContain("a PDF, up to 25 MB");
    expect(sampleFileProblem("IMAGE", { name: "campus.jpg", size: 0 })).toBe("The sample file is empty.");
  });

  // Meta, "Upload a file": "A file in one of the following formats: pdf, jpeg, jpg, png, mp4"
  it("offers the file picker only what Meta's upload takes", () => {
    expect([sampleAccept("IMAGE"), sampleAccept("VIDEO"), sampleAccept("DOCUMENT")]).toEqual([".jpg,.jpeg,.png", ".mp4", ".pdf"]);
    expect([sampleFileFits("IMAGE", "image/png", "IMAGE"), sampleFileFits("VIDEO", "video/3gpp", "VIDEO"), sampleFileFits("DOCUMENT", "image/png", "IMAGE")]).toEqual([true, false, false]);
    expect(SAMPLE_FILE_HELP.DOCUMENT).toBe("A PDF, up to 25 MB.");
  });

  it("is previewed by the sample's name", () => {
    expect(renderTemplate(draftComponents(draft()), { "header.media": "campus.jpg", "body.1": "Asha" })).toMatchObject({ header: null, media: { kind: "IMAGE", name: "campus.jpg" }, body: "Hi Asha, our open day is on Saturday." });
    expect(renderTemplate(draftComponents(draft()), {}).media).toEqual({ kind: "IMAGE", name: null });
  });
});

describe("the request that creates the template", () => {
  // Meta, "Template media": {"name":"limited_time_offer_tuscan_getaway_2023","language":"en_US","category":"MARKETING",
  //   "components":[{"type":"HEADER","format":"IMAGE","example":{"header_handle":["4::aW..."]}}]}
  it("carries the handle of the sample picture as Meta's example does", () => {
    expect(metaTemplateRequest(draft(), "4::aW...")).toEqual({
      name: "open_day", language: "en_US", category: "MARKETING",
      components: [
        { type: "HEADER", format: "IMAGE", example: { header_handle: ["4::aW..."] } },
        { type: "BODY", text: "Hi {{1}}, our open day is on Saturday.", example: { body_text: [["Asha"]] } },
      ],
    });
  });
  // Meta, "Template components", the utility example: {"type":"HEADER","format":"DOCUMENT","example":{"header_handle":["4::YX..."]}};
  // "Set to IMAGE, VIDEO, GIF, or DOCUMENT. … The syntax for defining a media header is the same for all media types."
  it("is the same for a file and a video", () => {
    const header = (headerMedia: "VIDEO" | "DOCUMENT") => (metaTemplateRequest(draft({ headerMedia }), "4::YX...").components as unknown[])[0];
    expect(header("DOCUMENT")).toEqual({ type: "HEADER", format: "DOCUMENT", example: { header_handle: ["4::YX..."] } });
    expect(header("VIDEO")).toEqual({ type: "HEADER", format: "VIDEO", example: { header_handle: ["4::YX..."] } });
  });
});

const credentials = { accessToken: "stand-in-token", appSecret: "stand-in-secret" };
const answer = (status: number, body: unknown) => ({ status, ok: status < 400, text: typeof body === "string" ? body : JSON.stringify(body) });
const respond = (...answers: Array<ReturnType<typeof answer> | Error>) => {
  const spy = vi.fn<MetaHttp>(async () => { const next = answers.shift(); if (!next || next instanceof Error) throw next ?? new Error("no more answers"); return next; });
  setMetaHttpForTests(spy);
  return spy;
};
const file = { bytes: Buffer.from("%PDF-1.7 sample"), mimeType: "application/pdf", fileName: "Fee plan 2027.pdf" };
const session = { id: "upload:the-session-name==?sig=the_signature" };
afterEach(() => setMetaHttpForTests(null));

describe("giving Meta the sample file", () => {
  // Meta, "Upload a file", step 1: POST /<APP_ID>/uploads?file_name=<FILE_NAME>&file_length=<FILE_LENGTH>&file_type=<FILE_TYPE>
  //   answers {"id":"upload:<UPLOAD_SESSION_ID>"}
  // Step 2: POST /upload:<UPLOAD_SESSION_ID>, --header "Authorization: OAuth <USER_ACCESS_TOKEN>", --header "file_offset: 0",
  //   --data-binary @<FILE_NAME>; answers {"h":"2:c2FtcGxl..."}
  it("starts an upload under the app's id, then sends the bytes, and returns the handle", async () => {
    const http = respond(answer(200, session), answer(200, { h: "2:c2FtcGxl..." }));
    expect(await metaUploadSample(credentials, "123456789", file)).toEqual({ ok: true, handle: "2:c2FtcGxl..." });
    expect(http).toHaveBeenCalledTimes(2);
    const [startUrl, start] = http.mock.calls[0], started = new URL(startUrl);
    expect([start.method, started.origin, started.pathname, start.body]).toEqual(["POST", "https://graph.facebook.com", "/v26.0/123456789/uploads", undefined]);
    expect([started.searchParams.get("file_name"), started.searchParams.get("file_length"), started.searchParams.get("file_type")]).toEqual(["Fee plan 2027.pdf", String(file.bytes.length), "application/pdf"]);
    expect(start.headers.Authorization).toBe("Bearer stand-in-token");
    const [sendUrl, sent] = http.mock.calls[1], target = new URL(sendUrl);
    expect([sent.method, target.pathname, target.searchParams.get("sig")]).toEqual(["POST", "/v26.0/upload:the-session-name==", "the_signature"]);
    expect([sent.headers.Authorization, sent.headers.file_offset]).toEqual(["OAuth stand-in-token", "0"]);
    expect(Buffer.from(sent.body as Uint8Array).equals(file.bytes)).toBe(true);
    // The proof on both calls; neither key in an address.
    const proof = createHmac("sha256", credentials.appSecret).update(credentials.accessToken).digest("hex");
    for (const [url] of http.mock.calls) {
      expect(new URL(url).searchParams.get("appsecret_proof")).toBe(proof);
      expect(url).not.toContain(credentials.accessToken);
      expect(url).not.toContain(credentials.appSecret);
    }
  });

  it("takes the plain session name of the guide, and a large file's long handle as it is", async () => {
    const long = Array.from({ length: 5 }, (_, part) => `4:${"QUJD".repeat(400)}${part}`).join("\n");
    const http = respond(answer(200, { id: "upload:abc123" }), answer(200, { h: long }));
    expect(await metaUploadSample(credentials, "123456789", file)).toEqual({ ok: true, handle: long });
    expect(http.mock.calls[1][0]).toMatch(/^https:\/\/graph\.facebook\.com\/v26\.0\/upload:abc123\?appsecret_proof=[0-9a-f]{64}$/);
  });

  it("tells a wrong app id, a missing permission, a refused token and a refused file apart", async () => {
    const reason = async (...answers: Parameters<typeof respond>) => { respond(...answers); const outcome = await metaUploadSample(credentials, "123456789", file); return outcome.ok ? "OK" : outcome.reason; };
    const error = (code: number, message = "Meta's words") => answer(code === 190 ? 401 : 400, { error: { code, message } });
    expect(await reason(error(100, "Unsupported post request. Object with ID '123456789' does not exist"))).toBe("APP_ID");
    expect(await reason(error(100, "Invalid appsecret_proof provided in the API argument"))).toBe("APP_SECRET");
    expect([await reason(error(10)), await reason(error(200)), await reason(error(3))]).toEqual(["PERMISSION", "PERMISSION", "PERMISSION"]);
    expect(await reason(error(190))).toBe("TOKEN");
    expect([await reason(answer(200, session), error(100)), await reason(answer(200, session), error(190))]).toEqual(["FILE", "TOKEN"]);
    // Nothing usable from Meta: the admin tries again.
    expect([await reason(new Error("socket closed")), await reason(answer(502, "<html>")), await reason(error(4)), await reason(answer(200, session), new Error("socket closed")), await reason(answer(200, session), answer(200, {}))])
      .toEqual(["UNAVAILABLE", "UNAVAILABLE", "UNAVAILABLE", "UNAVAILABLE", "UNAVAILABLE"]);
  });

  it("never follows a session name that would lead anywhere else", async () => {
    for (const id of ["123456789/subscribed_apps", "upload:../me", "https://example.com/upload:x", "upload:a#b", "upload:a b", "", 7]) {
      const http = respond(answer(200, { id }), answer(200, { h: "x" }));
      expect(await metaUploadSample(credentials, "123456789", file)).toEqual({ ok: false, reason: "UNAVAILABLE" });
      expect(http).toHaveBeenCalledTimes(1);
    }
  });

  it("explains each refusal to the admin without a code or a key", () => {
    const words = (code: WhatsAppErrorCode) => new WhatsAppError(code).userMessage;
    expect(words("APP_ID_MISSING")).toContain("has no App ID yet");
    expect(words("APP_ID_REFUSED")).toContain("Meta doesn't know this App ID");
    expect(words("SAMPLE_UPLOAD_NOT_ALLOWED")).toContain("isn't allowed to upload a file");
    expect(words("SAMPLE_FILE_REFUSED")).toContain("Meta didn't accept the sample file");
    expect(words("SAMPLE_FILE_TYPE")).toContain("Choose a sample of that type");
  });

  it("passes on Meta's refusal of the template, but never a key Meta repeats in it", async () => {
    respond(answer(400, { error: { code: 190, message: "Malformed access token stand-in-token" } }));
    expect(await metaCreateTemplate(credentials, "777", {})).toEqual({ ok: false, unavailable: false, message: "Malformed access token …" });
  });
});

describe("the windows, as they open", () => {
  const connection = (appId: string | null) => ({ id: "c1", provider: "META", name: "Main account", status: "ACTIVE", accountId: "777777", appId, health: "OK", healthMessage: null, checkedAt: null, webhookVerifiedAt: null, lastWebhookAt: null, templatesSyncedAt: null, webhookPath: "/x", numbers: [] }) as Connection;
  const nothing = () => undefined;
  const connect = (item: Connection | null) => renderToStaticMarkup(createElement(ConnectDialog, { connection: item, onClose: nothing, onSaved: nothing }));
  const box = (html: string, id: string) => new RegExp(`<input[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? "";

  it("Connect an account: the App ID is an optional box of its own, shown back when it is saved", () => {
    expect(connect(null)).toContain("App ID (optional)");
    expect(box(connect(null), "whatsapp-app-id")).toContain('value=""');
    expect(box(connect(connection("123456789")), "whatsapp-app-id")).toContain('value="123456789"');
    // The keys are never shown back.
    expect(box(connect(connection("123456789")), "whatsapp-token")).toContain('value=""');
  });
  it("New template: opens with a text heading as before, and names only the types still made at Meta", () => {
    const html = renderToStaticMarkup(createElement(TemplateBuilderDialog, { connections: [connection(null)], onClose: nothing, onCreated: nothing, onConnectionSaved: nothing }));
    expect(html).toContain('aria-label="Heading text"');
    expect(html).toContain("A place on top, a coupon code, a limited-time offer, a form, cards to swipe and login codes are made in Meta");
    expect(html).not.toContain("App ID");
  });
});
