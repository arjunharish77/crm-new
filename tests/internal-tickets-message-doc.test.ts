import { describe, expect, it } from "vitest";
import { editorJsonToMessageDoc, mentionsIn, messageDocSchema, messageText, MOST_MESSAGE_CHARACTERS, safeHref, textToMessageDoc } from "@/lib/internal-tickets/message-doc";

const text = (value: string, marks?: unknown[]) => ({ type: "text", text: value, ...(marks ? { marks } : {}) });
const paragraph = (...content: unknown[]) => ({ type: "paragraph", content });
const doc = (...content: unknown[]) => ({ type: "doc", content });
const link = (href: string) => ({ type: "link", attrs: { href } });
const item = (...content: unknown[]) => ({ type: "listItem", content });
const ok = (value: unknown) => messageDocSchema.safeParse(value).success;

describe("links in a message", () => {
  it("opens web, email and phone links only", () => {
    for (const href of ["https://example.com/a?b=1", "http://example.com", "mailto:asha@example.com", "tel:1234567890", "HTTPS://example.com"]) expect(safeHref(href), href).toBe(href);
    for (const href of ["javascript:alert(1)", "JavaScript:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)", "data:text/html,x", "vbscript:x", "file:///etc", "//example.com", "/dashboard", "https://", "", null, 5, `https://example.com/${"a".repeat(2000)}`]) expect(safeHref(href), String(href)).toBeNull();
  });
  it("keeps the words and drops a script link", () => {
    const cleaned = editorJsonToMessageDoc(doc(paragraph(text("Press here", [link("javascript:alert(1)"), { type: "bold" }]))));
    expect(cleaned).toEqual(doc(paragraph(text("Press here", [{ type: "bold" }]))));
    expect(ok(cleaned)).toBe(true);
    expect(ok(doc(paragraph(text("Press here", [link("javascript:alert(1)")]))))).toBe(false);
    expect(ok(doc(paragraph(text("Here", [{ type: "link", attrs: { href: "https://example.com", onclick: "alert(1)" } }]))))).toBe(false);
  });
});

describe("what the editor sends", () => {
  it("drops what isn't allowed: pictures, HTML, styles, unknown marks", () => {
    const cleaned = editorJsonToMessageDoc(doc(
      { type: "image", attrs: { src: "https://example.com/x.png", onerror: "alert(1)" } },
      { type: "heading", attrs: { level: 1 }, content: [text("Fee receipt")] },
      paragraph(text("<script>alert(1)</script>", [{ type: "textStyle", attrs: { color: "red" } }, { type: "bold" }, { type: "bold" }])),
    ));
    // Tags somebody typed stay as plain words: the text is never drawn as HTML.
    expect(cleaned).toEqual(doc({ type: "paragraph" }, paragraph(text("Fee receipt")), paragraph(text("<script>alert(1)</script>", [{ type: "bold" }]))));
    expect(ok(cleaned)).toBe(true);
  });
  it("the server refuses anything else sent past the editor", () => {
    for (const bad of [null, {}, { type: "doc", content: [] }, doc({ type: "image", attrs: { src: "x" } }), doc(paragraph({ type: "html", html: "<b>" })), { ...doc(paragraph(text("x"))), extra: 1 }, doc(paragraph(text(""))), doc(paragraph(text("x", [{ type: "color" }])))]) expect(ok(bad), JSON.stringify(bad)).toBe(false);
  });
  it("makes one level of a list in a list, and loses no words", () => {
    const cleaned = editorJsonToMessageDoc(doc({ type: "bulletList", content: [item(paragraph(text("Papers")), { type: "orderedList", content: [item(paragraph(text("Mark sheet"))), item(paragraph(text("Photo")))] }), item(paragraph(text("Fee")))] }));
    expect(cleaned).toEqual(doc({ type: "bulletList", content: [item(paragraph(text("Papers")), paragraph(text("Mark sheet")), paragraph(text("Photo"))), item(paragraph(text("Fee")))] }));
    expect(ok(cleaned)).toBe(true);
    expect(messageText(cleaned)).toBe("• Papers Mark sheet Photo\n• Fee");
  });
  it("is an empty paragraph for nothing at all", () => {
    for (const nothing of [null, undefined, {}, { content: null }, doc()]) expect(editorJsonToMessageDoc(nothing)).toEqual(doc({ type: "paragraph" }));
    expect(messageText(editorJsonToMessageDoc(null))).toBe("");
  });
  it("turns control characters into spaces", () => expect(messageText(editorJsonToMessageDoc(doc(paragraph(text("a\u0000b\u2028c")))))).toBe("a b c"));
});

describe("the length of a message", () => {
  it("ends at the limit, over all its paragraphs together", () => {
    const half = "a".repeat(MOST_MESSAGE_CHARACTERS / 2);
    expect(ok(doc(paragraph(text("a".repeat(MOST_MESSAGE_CHARACTERS)))))).toBe(true);
    const long = messageDocSchema.safeParse(doc(paragraph(text(half)), paragraph(text(half))));
    expect(long.success).toBe(false);
    expect(long.error?.issues[0].message).toBe("A message can have up to 10,000 characters.");
    expect(ok(doc(...Array.from({ length: 301 }, () => ({ type: "paragraph" }))))).toBe(false);
  });
});

describe("mentions and plain words", () => {
  const mention = (id: string, label: string) => ({ type: "mention", attrs: { id, label } });
  const message = editorJsonToMessageDoc(doc(paragraph(text("Ask "), mention("u1", "Asha Verma"), { type: "hardBreak" }, text("today")),
    { type: "orderedList", content: [item(paragraph(mention("u2", "Ravi"))), item(paragraph(mention("u1", "Asha Verma")))] }));
  it("finds each person once, also inside lists", () => {
    expect(mentionsIn(message)).toEqual(["u1", "u2"]);
    expect(ok(message)).toBe(true);
  });
  it("writes a mention as @name", () => expect(messageText(message)).toBe("Ask @Asha Verma\ntoday\n1. @Ravi\n2. @Asha Verma"));
  it("drops a mention of nobody", () => expect(mentionsIn(editorJsonToMessageDoc(doc(paragraph({ type: "mention", attrs: { label: "Nobody" } }))))).toEqual([]));
  it("reads plain text with its lines", () => {
    const written = textToMessageDoc("Hello\r\n\r\nPlease check");
    expect(written).toEqual(doc(paragraph(text("Hello")), { type: "paragraph" }, paragraph(text("Please check"))));
    expect(ok(written)).toBe(true);
  });
});

describe("what a browser would never send", () => {
  it("is read as an empty message, not a fault", () => {
    for (const odd of [{ content: 5 }, { content: "x" }, { content: [null, { type: "paragraph", content: 7 }, { type: "bulletList", content: {} }] }, 5, null]) expect(messageText(editorJsonToMessageDoc(odd))).toBe("");
  });
  it("loses the characters the database can't hold", () => {
    const zero = String.fromCharCode(0), half = String.fromCharCode(0xd83d);
    const cleaned = editorJsonToMessageDoc(doc(paragraph(text(`Fee${zero}receipt${half}`), { type: "mention", attrs: { id: "u1", label: `Asha${zero}` } }, text(" \u{1F600}"))));
    expect(messageText(cleaned)).toBe("Fee receipt @Asha \u{1F600}");
  });
  it("can't be nested without end, nor be mostly formatting", () => {
    let nested: any = { type: "bulletList", content: [item(paragraph(text("deep")))] };
    for (let level = 0; level < 5000; level++) nested = { type: "bulletList", content: [item(nested)] };
    expect(ok(editorJsonToMessageDoc(doc(nested)))).toBe(true);
    const heavy = Array.from({ length: 200 }, () => paragraph(text("x", [link(`https://example.com/${"a".repeat(1900)}`)])));
    expect(ok(editorJsonToMessageDoc(doc(...heavy)))).toBe(false);
  });
});
