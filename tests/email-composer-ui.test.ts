import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SendEmailButton } from "@/components/communications/composer/send-email-button";
import { EmailComposerForm, type EmailComposerFormProps } from "@/components/communications/composer/email-composer-form";
import { initialSenderId, sendEmailBlockedReason, sendOutcomeMessage, type EmailComposerContext } from "@/components/communications/composer/types";
import { EMPTY_COMPOSER_DOC } from "@/lib/communication-templates/composer-doc";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

// Record email composer (piece 2): the button's blocked states (no email, Do not Email) carry their
// reason, and the form's states (designed template read-only, legacy plain text, sender choice).

const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(TooltipProvider, null, element));

const context = (over: Partial<EmailComposerContext> = {}): EmailComposerContext => ({
  recipient: "asha@example.org",
  blocked: null,
  route: "COMM_SERVICE",
  html: true,
  from: { mode: "PICK", senders: [{ id: "snd_team", name: "Admissions", address: "team@school.example" }], defaultSenderId: "snd_team" },
  templates: [
    { id: "tpl_plain", name: "Follow up", locale: "en", purpose: "BUSINESS_COMMUNICATION", kind: "EDITABLE", subject: "Hi" },
    { id: "tpl_designed", name: "Brochure", locale: null, purpose: "BUSINESS_COMMUNICATION", kind: "DESIGNED", subject: "Our brochure" },
  ],
  approvalRequired: false,
  ...over,
});

const formProps = (over: Partial<EmailComposerFormProps> = {}): EmailComposerFormProps => ({
  context: context(),
  senderId: "snd_team",
  onSenderChange: () => undefined,
  templateId: "",
  onTemplateChange: () => undefined,
  subject: "",
  onSubjectChange: () => undefined,
  doc: EMPTY_COMPOSER_DOC,
  editorKey: 0,
  onDocChange: () => undefined,
  designed: null,
  unfilled: [],
  preview: null,
  ...over,
});

describe("Send email button", () => {
  it("no email: disabled (aria-disabled, still focusable) with the reason as its description and tooltip", () => {
    const reason = sendEmailBlockedReason({ context: context({ recipient: null, blocked: { code: "NO_EMAIL", message: "This record has no email address you can see." } }), loading: false, error: null });
    expect(reason).toBe("This record has no email address you can see.");
    const html = render(createElement(SendEmailButton, { blockedReason: reason, onOpen: () => undefined }));
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('data-send-email="blocked"');
    expect(html).toMatch(/aria-describedby="[^"]+"/);
    expect(html).toContain('class="sr-only">This record has no email address you can see.</span>');
    expect(html).toContain("</svg>Email</button>");
    expect(html).not.toMatch(/<button[^>]*\sdisabled=""/);
  });

  it("Do not Email: the phone bar button says why too", () => {
    const reason = sendEmailBlockedReason({ context: context({ blocked: { code: "DO_NOT_EMAIL", message: "This person is marked Do not Email." } }), loading: false, error: null });
    const html = render(createElement(SendEmailButton, { blockedReason: reason, onOpen: () => undefined, variant: "bar" }));
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain("This person is marked Do not Email.");
    expect(html).toMatch(/Email<\/button>/);
  });

  it("ready: an ordinary button", () => {
    const html = render(createElement(SendEmailButton, { blockedReason: sendEmailBlockedReason({ context: context(), loading: false, error: null }), onOpen: () => undefined }));
    expect(html).toContain('data-send-email="ready"');
    expect(html).not.toContain("aria-disabled");
  });

  it("while loading or after a failed load, the button explains itself", () => {
    expect(sendEmailBlockedReason({ context: null, loading: true, error: null })).toMatch(/Checking/);
    expect(sendEmailBlockedReason({ context: null, loading: false, error: "Record not found." })).toBe("Record not found.");
  });
});

describe("composer form", () => {
  it("To is the record's address, read-only; From preselects the person's default business sender", () => {
    const html = render(createElement(EmailComposerForm, formProps()));
    expect(html).toMatch(/<input[^>]*readonly=""[^>]*value="asha@example.org"/i);
    expect(html).toContain(">To</label>");
    expect(html).toContain(">From</label>");
    // The From picker is a labelled combobox (Radix renders the chosen item only in the browser).
    expect(html).toMatch(/<label[^>]*for="([^"]+)"[^>]*>From<\/label><button[^>]*role="combobox"[^>]*id="\1"/);
    expect(html).toContain('data-composer-mode="edit"');
    expect(html).toContain(">Subject</label>");
    expect(html).toContain("Message");
    expect(initialSenderId(context().from)).toBe("snd_team");
    expect(initialSenderId({ mode: "PICK", senders: [{ id: "a", name: "A", address: "a@x.example" }, { id: "b", name: "B", address: "b@x.example" }], defaultSenderId: null })).toBe("");
  });

  it("a designed template is read-only: subject locked, sandboxed preview, no editor", () => {
    const html = render(createElement(EmailComposerForm, formProps({
      templateId: "tpl_designed",
      designed: { kind: "DESIGNED", templateId: "tpl_designed", subject: "Our brochure, Asha", previewHtml: "<!DOCTYPE html><p>Designed</p>", masked: ["phone"], missing: [] },
    })));
    expect(html).toContain('data-composer-mode="designed"');
    expect(html).toContain('data-designed-template="tpl_designed"');
    expect(html).toMatch(/<input[^>]*readonly=""[^>]*value="Our brochure, Asha"/i);
    expect(html).toMatch(/<iframe[^>]*title="Template preview"[^>]*sandbox=""/);
    expect(html).toContain("sent exactly as designed");
    expect(html).toContain("Hidden from you, shown as •••: phone");
    expect(html).not.toContain('role="textbox"');
    expect(html).not.toContain("Formatting");
  });

  it("legacy route: the workspace's default sender, and formatting is turned into plain text", () => {
    const html = render(createElement(EmailComposerForm, formProps({ context: context({ route: "LEGACY", html: false, from: { mode: "WORKSPACE_DEFAULT", name: "Admissions", address: "admissions@school.example" } }) })));
    expect(html).toContain("Admissions &lt;admissions@school.example&gt;");
    expect(html).toContain("This workspace sends plain-text email");
  });

  it("blocked while open (Do not Email set meanwhile), approval and unfilled-field notes", () => {
    const html = render(createElement(EmailComposerForm, formProps({
      context: context({ blocked: { code: "DO_NOT_EMAIL", message: "This person is marked Do not Email." }, approvalRequired: true }),
      unfilled: ["Course"],
    })));
    expect(html).toContain('data-composer-blocked="DO_NOT_EMAIL"');
    expect(html).toContain("needs an admin to approve");
    expect(html).toContain("No value for Course");
  });

  it("no sender set up for the person: says so (the workspace rules may still choose one)", () => {
    const html = render(createElement(EmailComposerForm, formProps({ context: context({ from: { mode: "PICK", senders: [], defaultSenderId: null } }) })));
    expect(html).toContain("No sender is set up for you");
  });

  it("a preview on the legacy route shows the plain text that will be sent", () => {
    const html = render(createElement(EmailComposerForm, formProps({ preview: { subject: "Your visit", text: "Hello Asha\n\n- Fees", route: "LEGACY", previewHtml: null } })));
    expect(html).toContain('aria-label="Preview"');
    expect(html).toContain("Hello Asha");
    expect(html).not.toContain("<iframe");
  });
});

describe("send outcome toasts", () => {
  it("queued, sent for approval, or blocked", () => {
    expect(sendOutcomeMessage({ status: "PENDING_APPROVAL", requestId: "r" }).text).toMatch(/sent for approval/i);
    expect(sendOutcomeMessage({ status: "QUEUED", route: "COMM_SERVICE", messageRef: "m" })).toEqual({ tone: "success", text: "Email queued. It appears on the timeline once it's sent." });
    expect(sendOutcomeMessage({ status: "QUEUED", route: "LEGACY", messageRef: "o" }).text).toBe("Email queued.");
    expect(sendOutcomeMessage({ status: "SUPPRESSED", route: "LEGACY", messageRef: "o" }).tone).toBe("warning");
  });
});
