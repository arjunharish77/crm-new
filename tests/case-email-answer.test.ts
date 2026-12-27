import { describe, expect, it } from "vitest";
import { answerBlockedReason, answerKept, answerSubject } from "@/lib/case-email-answer";
import { composerDocText, plainTextToRichTextDoc } from "@/lib/communication-templates/composer-doc";

describe("answering a case by email", () => {
  it("keeps the requester's subject, so their next email joins the case", () => {
    expect(answerSubject({ subject: " Fee  receipt ", caseNumber: 7 })).toBe("Re: Fee receipt");
    expect(answerSubject({ subject: "RE: Fee receipt", caseNumber: 7 })).toBe("RE: Fee receipt");
  });
  it("uses the case number when the subject can't be sent as it is", () => {
    for (const subject of ["", "Call [number hidden]", "Hello {{lead.name}}", "x".repeat(251)]) expect(answerSubject({ subject, caseNumber: 7 })).toBe("Your case #7");
  });
  it("only answers the address the question came from", () => {
    expect(answerBlockedReason("demo@example.com", " Demo@Example.com ")).toBeNull();
    expect(answerBlockedReason("demo@example.com", null)).toBeNull();
    expect(answerBlockedReason("demo@example.com", "parent@example.com")).toMatch(/another email address/);
  });
  it("keeps on the case what was sent, a note while it waits for approval, and nothing when it was blocked", () => {
    expect(answerKept({ status: "QUEUED", route: "LEGACY", messageRef: null }, "Here it is")).toEqual({ body: "Here it is", isInternal: false });
    expect(answerKept({ status: "PENDING_APPROVAL", requestId: "r" }, "Here it is")).toEqual({ body: expect.stringMatching(/waits for an admin's approval[\s\S]*Here it is/), isInternal: true });
    expect(answerKept({ status: "SUPPRESSED", route: "LEGACY", messageRef: null }, "Here it is")).toBeNull();
  });
  it("reads the window's text back as it was typed", () => {
    const text = "Hello,\nyour receipt is ready.\n\nRegards";
    expect(composerDocText(plainTextToRichTextDoc(text))).toBe(text);
    const item = (words: string) => ({ type: "listItem" as const, content: [{ type: "paragraph" as const, content: [{ type: "text" as const, text: words }] }] });
    expect(composerDocText({ type: "doc", content: [{ type: "orderedList", content: [item("Marks sheet"), item("Photo")] }] } as never)).toBe("1. Marks sheet\n2. Photo");
  });
});
