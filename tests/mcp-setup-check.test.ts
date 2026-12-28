import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const logged = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server/logger", async (original) => ({ ...(await original<typeof import("@/lib/server/logger")>()), logEvent: logged }));

import { connectionFindings, emailFindings, neutral, runSetupCheck, SETUP_PARTS, type Finding, type Reads } from "@/lib/server/mcp/setup-check";
import { setupCheckModule } from "@/mcp/modules/setup-check";

const finding = (part: Finding["part"], urgency: Finding["urgency"], href?: string): Finding => ({ part, urgency, what: `${part} ${urgency}`, why: "w", fixIt: "f", ...(href ? { href } : {}) });
const nothing = async () => ({ findings: [] });
const reads = (more: Partial<Reads>): Reads => ({ ...Object.fromEntries(SETUP_PARTS.map((part) => [part, nothing])) as unknown as Reads, ...more });
const email = (key: string, status: string, more = {}) => ({ key, label: key, status, summary: "Ask Unnatify.", missing: [] as string[], fixedBy: "CLIENT_ADMIN", href: "/dashboard/communications/domains", required: true, ...more });

describe("the set-up check", () => {
  it("goes on when a part fails, names it, and keeps its error text to itself", async () => {
    const answer = await runSetupCheck(SETUP_PARTS, reads({
      automations: async () => { throw new Error("connect failed for someone@example.com"); },
      journeys: async () => { throw new Error("MODULE_DISABLED:JOURNEY_ORCHESTRATION"); },
      fields: async () => ({ findings: [finding("fields", "tidy", "/dashboard/settings/data/fields")] }),
    }));
    expect(answer).toMatchObject({ total: 1, couldNotBeChecked: ["Automations"], notSwitchedOn: ["Marketing journeys"] });
    expect(answer.warning).toBeTruthy();
    expect(answer.nothingFoundIn).not.toContain("Automations");
    expect(JSON.stringify(answer)).not.toContain("connect failed");
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("puts what is broken first, and leaves out a first step another part already names", async () => {
    const answer = await runSetupCheck(SETUP_PARTS, reads({
      fields: async () => ({ findings: [finding("fields", "tidy")] }), connections: async () => ({ findings: [finding("connections", "broken", "/dashboard/settings/integrations")] }),
      firstSteps: async () => ({ findings: [finding("firstSteps", "unfinished", "/dashboard/settings/integrations"), finding("firstSteps", "unfinished", "/dashboard/leads")] }),
    }));
    expect((answer.findings as Array<{ urgency: string }>).map((item) => item.urgency)).toEqual(["broken", "unfinished", "tidy"]);
  });

  it("doesn't call a part that wasn't looked at fine", async () => {
    const answer = await runSetupCheck(["sending", "modules"], reads({ sending: async () => ({ findings: [], skipped: "off" }), modules: async () => ({ findings: [], skipped: "not yet", notes: ["later"] }) }));
    expect(answer.nothingFoundIn).toBeUndefined();
    expect(answer).toMatchObject({ total: 0, notSwitchedOn: ["Email senders and domains"], notes: ["Parts of the CRM: later"] });
  });

  it("reports connections that fail, not the ones nobody set up", () => {
    const check = (key: string, status: string, detail?: string) => ({ key, label: key, status, detail });
    const list = [check("telephony", "degraded", "9 of 10 calls could not be started in the last 24 hours."), check("webhooks", "not_configured"), check("worker_queue_heavy", "degraded", "Some work failed."), check("storage", "error", "It isn't answering now."), check("channel_email", "degraded", "Set up, but switched off")];
    expect(connectionFindings(list, false).map((item) => [item.what.split(":")[0], item.urgency, !!item.href])).toEqual([["telephony", "broken", true], ["storage", "broken", false], ["channel_email", "unfinished", true]]);
    expect(connectionFindings(list, true).map((item) => item.what.split(":")[0])).toEqual(["telephony", "storage"]);
  });

  it("looks at senders and domains only where the CRM's email is on, without the maker's name", () => {
    expect(emailFindings([email("features", "ACTION"), email("domain", "ACTION")])).toMatchObject({ findings: [], skipped: "off" });
    const { findings } = emailFindings([email("features", "DONE"), email("domain", "ACTION"), email("credits", "ACTION", { fixedBy: "PLATFORM" }), email("routing", "INFO")]);
    expect(findings.map((item) => [item.what, item.href])).toEqual([["domain: Ask your CRM support team.", "/dashboard/communications/domains"], ["credits: Ask your CRM support team.", undefined]]);
    expect(emailFindings([email("features", "ACTION", { missing: ["COMMUNICATIONS_PAUSED"], fixedBy: "PLATFORM" }), email("domain", "ACTION")]).findings).toHaveLength(1);
    expect(neutral("Unnatify needs to set the price. Unnatify email is off.")).toBe("Your CRM support team needs to set the price. The CRM's own email is off.");
  });

  it("is one tool for workspace admins themselves", () => {
    expect(setupCheckModule.tools.map((tool) => [tool.name, tool.level, tool.adminOnly, tool.callers.join()])).toEqual([["check_setup", "read", true, "PERSON"]]);
  });
});
