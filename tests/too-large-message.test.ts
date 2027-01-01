import { describe, expect, it } from "vitest";
import { getUserFriendlyError } from "@/lib/error-utils";

// The web server refuses a request over its size limit with an empty 413, so the screen has only the status
// (HTTP/2) or "Request Entity Too Large" (HTTP/1.1). "Please try again" would send the person round in circles.
describe("what a person reads when something is too large to send", () => {
  const words = "This is too large to send. Make it smaller and try again.";
  it.each(["", "Request Entity Too Large", "Payload Too Large", "Content Too Large", "API request failed"])("the web server's own answer: %j", (message) => {
    expect(getUserFriendlyError({ status: 413, message })).toBe(words);
  });
  it("keeps the CRM's own, more exact sentence", () => {
    expect(getUserFriendlyError({ status: 413, message: "A file can be up to 25 MB." })).toBe("A file can be up to 25 MB.");
  });
});
