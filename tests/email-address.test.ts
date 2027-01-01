import { describe, expect, it } from "vitest";
import { emailAddress } from "@/lib/email-address";

// INT-14: one meaning of "a valid email address", for the browser and the server.
describe("emailAddress", () => {
  it.each([
    ["asha@example.com", "asha@example.com"],
    ["  Asha.Rao+mba@Mail.Example.co.in ", "Asha.Rao+mba@Mail.Example.co.in"],
    ["o'neil_9@ex-ample.org", "o'neil_9@ex-ample.org"],
    ["Asha Rao <asha@example.com>", "asha@example.com"],
    ["<asha@example.com>", "asha@example.com"],
    ["\u200basha@example.com\u202c", "asha@example.com"],
    ["asha@xn--bcher-kva.example", "asha@xn--bcher-kva.example"],
    ["asha@bücher.example", "asha@bücher.example"],
  ])("takes %j", (given, expected) => expect(emailAddress(given)).toBe(expected));

  it.each([
    "", "   ", null, undefined, 5, {}, "asha", "asha@", "@example.com", "asha@example", "asha@gmail,com", "asha@example.com, ravi@example.com",
    "asha@example.com ravi@example.com", "asha@example.com;ravi@example.com", "asha@example.com,ravi@example.com", "a@b@example.com", "asha rao@example.com", "asha..rao@example.com", ".asha@example.com", "asha.@example.com",
    "asha@-example.com", "asha@example-.com", "asha@example..com", "asha@example.com.", "asha@example.c", "asha@10.0.0.1", "<script>@example.com", "asha@exa<mple.com", "not given", "NA", "9876543210",
    `${"a".repeat(65)}@example.com`, `asha@${"a".repeat(64)}.com`, `asha@${"abcdefghij.".repeat(23)}com`,
  ])("refuses %j", (given) => expect(emailAddress(given)).toBeNull());
});
