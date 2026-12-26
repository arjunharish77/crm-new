import { describe, expect, it } from "vitest";
import { activityFields, summariseActivity } from "@/lib/server/request-activity";

const LEAD_A = "3f0b8a52-7c1d-4e7f-9a55-0c2f6d1e8b11";
const LEAD_B = "a1c2e3f4-1111-4222-8333-944455556666";

function request(path: string, page: string | null, method = "GET") {
  return new Request(`https://crm.example.test${path}`, { method, headers: page ? { referer: `https://crm.example.test${page}` } : {} });
}

describe("which screens and requests were busiest", () => {
  it("leaves query strings, ids and anything that isn't a plain word out of the request", () => {
    const { action } = activityFields(request(`/api/leads/${LEAD_A}?search=ravi@example.test`, null));
    expect(action).toBe("GET /api/leads/:id");
    expect(activityFields(request("/api/records/LEAD/clx8f3k2p0001abcd9xyz/feed?kind=all", null)).action).toBe("GET /api/records/LEAD/:id/feed");
    expect(activityFields(request("/api/lookup/ravi%40example.test", null)).action).toBe("GET /api/lookup/:id");
    expect(activityFields(request("/api/lookup/9876543210", null)).action).toBe("GET /api/lookup/:id");
    expect(activityFields(request("/api/automation-v2/runs", null, "POST")).action).toBe("POST /api/automation-v2/runs");
  });

  it("takes the screen from the page that asked, without its query string", () => {
    expect(activityFields(request("/api/leads", `/dashboard/leads/${LEAD_A}?tab=notes`)).page).toBe(`/dashboard/leads/${LEAD_A}`);
    expect(activityFields(request("/api/leads", null)).page).toBeNull();
    expect(activityFields(new Request("https://crm.example.test/api/leads", { headers: { referer: "not a url" } })).page).toBeNull();
  });

  it("groups record pages, counts the different records, and never returns a record id", () => {
    const summary = summariseActivity({
      [`p:/dashboard/leads/${LEAD_A}`]: "60",
      [`p:/dashboard/leads/${LEAD_B}`]: "30",
      "p:/dashboard/tasks": "10",
      "a:GET /api/leads/:id": "70",
      "a:GET /api/tasks": "20",
      "a:PATCH /api/tasks/:id": "6",
      "a:GET /api/teams": "4",
    });
    expect(summary).toEqual({
      counted: 100,
      pages: [
        { page: "/dashboard/leads/:id", label: "Leads record pages", requests: 90, share: 90, different: 2 },
        { page: "/dashboard/tasks", label: "Tasks", requests: 10, share: 10, different: 1 },
      ],
      actions: [
        { action: "GET /api/leads/:id", requests: 70, share: 70 },
        { action: "GET /api/tasks", requests: 20, share: 20 },
        { action: "PATCH /api/tasks/:id", requests: 6, share: 6 },
      ],
    });
    expect(JSON.stringify(summary)).not.toContain(LEAD_A);
  });

  it("names nested screens and the home page", () => {
    const labels = summariseActivity({ "a:GET /api/x": "3", "p:/dashboard": "2", "p:/dashboard/settings/lead-statuses": "1" })!.pages.map((page) => page.label);
    expect(labels).toEqual(["Home", "Settings › Lead statuses"]);
  });

  it("has nothing to say when nothing was counted", () => {
    expect(summariseActivity({})).toBeNull();
    expect(summariseActivity(null)).toBeNull();
  });
});
