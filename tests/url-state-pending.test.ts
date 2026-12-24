import { beforeEach, describe, expect, it } from "vitest";
import { currentSearch, forgetPendingSearch, nextSearch } from "@/hooks/use-url-state";

// Two values set before the router has changed the address must both end up in it.
describe("url state while the address is still changing", () => {
  beforeEach(() => forgetPendingSearch());
  const at = (search: string, pathname = "/dashboard/settings/integrations") => ({ pathname, search });

  it("keeps the first value when a second one is set straight after", () => {
    expect(nextSearch(at("?section=health"), "section", "phone-system", 0)).toBe("?section=phone-system");
    expect(nextSearch(at("?section=health"), "phoneTab", "numbers", 10)).toBe("?section=phone-system&phoneTab=numbers");
    expect(currentSearch(at("?section=phone-system"), 20)).toBe("?section=phone-system&phoneTab=numbers");
    expect(currentSearch(at("?section=phone-system&phoneTab=numbers"), 30)).toBe("?section=phone-system&phoneTab=numbers");
    // Caught up: the address counts again from here.
    expect(currentSearch(at("?section=webhooks"), 40)).toBe("?section=webhooks");
  });

  it("removes a value that is back to its default", () => {
    expect(nextSearch(at("?section=health"), "section", null, 0)).toBe("");
    expect(currentSearch(at("?section=health"), 1)).toBe("");
  });

  it("follows the address on another page, after Back, and when the change never came", () => {
    nextSearch(at("?a=1"), "a", "2", 0);
    expect(currentSearch(at("?a=1", "/dashboard/leads"), 1)).toBe("?a=1");
    nextSearch(at("?a=1"), "a", "2", 0);
    forgetPendingSearch();
    expect(currentSearch(at("?a=1"), 1)).toBe("?a=1");
    nextSearch(at("?a=1"), "a", "2", 0);
    expect(currentSearch(at("?a=1"), 5000)).toBe("?a=1");
  });
});
