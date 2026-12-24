import { describe, expect, it } from "vitest";
import { checkFile, contentMatches, extensionFor, FILE_ACCEPT, fileSize, knownMimeType, MAX_RECEIVED_BYTES, MAX_RECEIVED_BYTES_PER_CHAT_PER_DAY, MAX_RECEIVED_FILES_PER_CHAT_PER_DAY, notDownloadedMessage, receivedFileRoom } from "@/lib/whatsapp/files";

const bytes = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));

describe("files WhatsApp takes", () => {
  it("goes by the name's ending and Meta's size limits", () => {
    expect(checkFile("Fee sheet.PDF", 10)).toMatchObject({ ok: true, type: { kind: "DOCUMENT", mimeType: "application/pdf" } });
    expect(checkFile("photo.png", 5 * 1024 * 1024)).toMatchObject({ ok: true });
    expect(checkFile("photo.png", 5 * 1024 * 1024 + 1)).toEqual({ ok: false, code: "FILE_TOO_LARGE" });
    expect(checkFile("a.pdf", 0)).toEqual({ ok: false, code: "FILE_EMPTY" });
    for (const name of ["setup.exe", "page.html", "drawing.svg", "photo.png.exe", "pdf", ""]) expect(checkFile(name, 10)).toEqual({ ok: false, code: "FILE_TYPE" });
    expect(FILE_ACCEPT).not.toMatch(/svg|html/);
  });

  it("recognises a file posing as another type", () => {
    expect(contentMatches("application/pdf", bytes("%PDF-1.7"))).toBe(true);
    expect(contentMatches("image/png", bytes("<html>"))).toBe(false);
    expect(contentMatches("image/webp", bytes("RIFF1234WEBP"))).toBe(true);
    expect(contentMatches("audio/ogg", bytes("OggS"))).toBe(true);
    expect(contentMatches("text/plain", bytes("a\0b"))).toBe(false);
    expect(contentMatches("text/html", bytes("PK\x03\x04"))).toBe(false);
    expect(contentMatches("image/png", new Uint8Array())).toBe(false);
  });

  it("keeps only types it knows, so nothing else is ever shown in the page", () => {
    expect(knownMimeType("audio/ogg; codecs=opus")).toBe("audio/ogg");
    for (const type of ["text/html", "image/svg+xml", null, ""]) expect(knownMimeType(type)).toBeNull();
    expect([extensionFor("image/jpeg"), extensionFor(null)]).toEqual(["jpg", "bin"]);
    expect([fileSize(10), fileSize(1024 * 1024 * 2.5), fileSize(null)]).toEqual(["1 KB", "2.5 MB", ""]);
  });
});

describe("files customers send: a cap for each chat's day", () => {
  const MB = 1024 * 1024;
  it("takes an ordinary day's files, each up to Meta's own limit", () => {
    expect(receivedFileRoom({ files: 0, bytes: 0 }, null)).toEqual({ ok: true, maxBytes: MAX_RECEIVED_BYTES });
    expect(receivedFileRoom({ files: 12, bytes: 40 * MB }, 3 * MB)).toEqual({ ok: true, maxBytes: MAX_RECEIVED_BYTES });
  });
  it("stops copying once a chat has sent more than anyone sends in a day", () => {
    expect(receivedFileRoom({ files: MAX_RECEIVED_FILES_PER_CHAT_PER_DAY, bytes: MB }, 10)).toEqual({ ok: false });
    expect(receivedFileRoom({ files: 3, bytes: MAX_RECEIVED_BYTES_PER_CHAT_PER_DAY }, null)).toEqual({ ok: false });
    // What Meta says the file weighs is checked before anything is downloaded.
    expect(receivedFileRoom({ files: 3, bytes: MAX_RECEIVED_BYTES_PER_CHAT_PER_DAY - 5 * MB }, 6 * MB)).toEqual({ ok: false });
    // When Meta doesn't say, the download itself is cut off at what is left of the day.
    expect(receivedFileRoom({ files: 3, bytes: MAX_RECEIVED_BYTES_PER_CHAT_PER_DAY - 5 * MB }, null)).toEqual({ ok: true, maxBytes: 5 * MB });
  });
  it("says in the chat why a file isn't there", () => {
    expect(notDownloadedMessage("DAILY_LIMIT")).toMatch(/tomorrow/);
    expect(notDownloadedMessage("STORAGE_FULL")).toMatch(/storage is full/);
    expect([notDownloadedMessage(null), notDownloadedMessage("toString")]).toEqual([null, null]);
  });
});
