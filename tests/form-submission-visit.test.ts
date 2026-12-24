import { describe, expect, it } from "vitest";
import { visitDevice, visitedFrom } from "@/lib/forms/submission-visit";

const IPAD = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

describe("what is kept about a form visit", () => {
  it.each([
    ["phone", "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1"],
    ["phone", "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36"],
    ["phone", "Mozilla/5.0 (Linux; Android 15; SM-S921B Build/AP3A; wv) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36 Instagram 350.0"],
    ["tablet", "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"],
    ["tablet", "Mozilla/5.0 (iPad; CPU OS 12_5 like Mac OS X) AppleWebKit/605.1.15 Version/12.1 Mobile/15E148 Safari/604.1"],
    ["computer", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36"],
    ["computer", "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"],
    ["computer", IPAD],
    [null, "curl/8.7.1"],
    [null, ""],
    [null, null],
  ])("device: %s", (device, userAgent) => expect(visitDevice(userAgent)).toBe(device));

  it("an iPad that calls itself a Mac is known by its touch screen", () => {
    expect(visitDevice(IPAD, true)).toBe("tablet");
    expect(visitDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0", true)).toBe("computer");
  });

  it.each([
    ["https://www.Example.com/courses/mba/?utm_source=x&email=a@b.com#apply", "example.com/courses/mba"],
    ["https://www.google.com/", "google.com"],
    ["http://localhost:3000/page", "localhost:3000/page"],
    ["https://user:secret@example.com/page", "example.com/page"],
    ["https://example.com/student/a@b.com", "example.com"],
    ["https://example.com/student/a%40b.com/form", "example.com"],
    ["https://example.com/call/9876543210", "example.com"],
    ["https://example.com/invite/Ab3dE6gH9jK2mN5pQ8sT1vW4", "example.com"],
    ["https://example.com/online-mba-in-business-analytics-and-data", "example.com/online-mba-in-business-analytics-and-data"],
    [`https://example.com/${"long-".repeat(80)}`, "example.com"],
    ["android-app://com.google.android.gm/", null],
    ["javascript:alert(1)", null],
    ["not an address", null],
    ["", null],
    [42, null],
    [undefined, null],
  ])("page: %s", (referrer, page) => expect(visitedFrom(referrer, "https://crm.example/f/enquiry")).toBe(page));

  it("the form opened again from itself is no page", () => {
    expect(visitedFrom("https://crm.example/f/enquiry?a=1", "https://crm.example/f/enquiry")).toBeNull();
    expect(visitedFrom("https://crm.example/f/other", "https://crm.example/f/enquiry")).toBe("crm.example/f/other");
  });
});
