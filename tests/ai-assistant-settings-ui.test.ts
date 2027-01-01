import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }), usePathname: () => "/dashboard/settings/messaging/ai-assistant", useSearchParams: () => new URLSearchParams() }));

import { AiAssistantLoadState, aiModuleLabel, aiSettingsGate } from "@/app/dashboard/settings/messaging/ai-assistant/load-state";
import { AI_RECORD_WORKFLOWS } from "@/lib/ai-workflows";
import { AiTextCount } from "@/components/ai/ai-text-count";

// UI audit 2026-12-16 (AI-01, bug): the AI assistant settings page returned its load-error state from
// inside saveSettings, so a failed load left the page on "Loading…" for ever. AI-02/AI-03: the allowed
// modules were clickable Badges tied to a duplicate id.

const PAGE = readFileSync(join(process.cwd(), "src/app/dashboard/settings/messaging/ai-assistant/page.tsx"), "utf8");

describe("AI assistant settings: load gate (AI-01)", () => {
  it("a load error wins over 'no settings yet', so the page can't stay on loading", () => {
    expect(aiSettingsGate(null, true)).toBe("error");
    expect(aiSettingsGate(null, false)).toBe("loading");
    expect(aiSettingsGate({ enabled: false }, false)).toBe("ready");
    expect(aiSettingsGate({ enabled: false }, true)).toBe("error");
  });

  it("the error state has a retry and keeps the page header; loading keeps the header too", () => {
    const onRetry = vi.fn();
    const error = renderToStaticMarkup(createElement(AiAssistantLoadState, { gate: "error", onRetry }));
    expect(error).toContain("AI assistant");
    expect(error).toContain("AI settings couldn&#x27;t be loaded");
    expect(error).toContain("Try again");
    expect(error).toContain('role="alert"');
    const loading = renderToStaticMarkup(createElement(AiAssistantLoadState, { gate: "loading", onRetry }));
    expect(loading).toContain("AI assistant");
    expect(loading).toContain('role="status"');
    expect(loading).not.toContain("Try again");
  });

  it("the page checks the gate before rendering, and saveSettings no longer returns an error element", () => {
    const save = PAGE.slice(PAGE.indexOf("const saveSettings"), PAGE.indexOf("const testConnection"));
    expect(save).not.toContain("ErrorState");
    expect(save).not.toContain("loadError");
    expect(PAGE).toMatch(/const gate = aiSettingsGate\(settings, loadError\);\s*if \(gate !== "ready"/);
  });
});

describe("AI assistant settings: modules and labels (AI-02 to AI-05)", () => {
  it("module keys read as names", () => {
    expect(aiModuleLabel("LEAD")).toBe("Leads");
    expect(aiModuleLabel("OPPORTUNITY")).toBe("Opportunities");
    expect(aiModuleLabel("REPORTS")).toBe("Reports");
    expect(aiModuleLabel("OTHER")).toBe("Other");
    expect(aiModuleLabel("CONNECTION_TEST")).toBe("Connection test");
  });

  it("everything the usage log files a request under reads as a name, never as code", () => {
    const server = readFileSync("src/lib/server/ai-assistant.ts", "utf8");
    const logged = [...server.matchAll(/module: "([A-Z_]+)"/g)].map((match) => match[1]);
    expect(logged).toEqual(expect.arrayContaining(["DRAFT_COMMUNICATION", "NL_REPORT"]));
    const actions = server.slice(server.indexOf("export type BuiltInAiAction"), server.indexOf("async function enforceAiRequestPolicy"));
    const keys = [...logged, ...[...actions.matchAll(/\| "([a-z_]+)"/g)].map((match) => match[1]), ...AI_RECORD_WORKFLOWS.map((item) => item.key)];
    expect(keys.length).toBeGreaterThan(10);
    for (const key of keys) expect(aiModuleLabel(key), key).not.toMatch(/_|^[A-Z]{2,}|^[a-z]/);
    expect(aiModuleLabel("summarize_record")).toBe("Summarize");
    expect(aiModuleLabel("NL_REPORT")).toBe("Report from a question");
    expect(aiModuleLabel("DRAFT_COMMUNICATION")).toBe("Draft a message");
    expect(aiModuleLabel("SOME_OLD_THING")).toBe("Some old thing");
  });

  it("a test that a spend limit refused is not drawn as a broken connection, and the usage figures are read again after a test", () => {
    const run = PAGE.slice(PAGE.indexOf("const testConnection"), PAGE.indexOf("const saveTemplate"));
    expect(run).toContain("void loadUsage();");
    expect(PAGE).toContain('testResult.ok ? "default" : testResult.blocked ? "info" : "destructive"');
    expect(PAGE).toContain("It counts towards the spend limits and shows in Usage and cost.");
    // Only saved settings are tested, so the limits and the price are the ones the workspace really has.
    expect(run).toContain("if (hasUnsavedSettings ||");
  });

  it("an empty monthly limit says what it means, and typed texts show a count only near their limit (SVC-13)", () => {
    expect(PAGE).toContain("placeholder={`${AI_MONTHLY_LIMIT_USD} (standard)`}");
    expect(PAGE).toContain("An empty monthly limit is the standard one of {usd(AI_MONTHLY_LIMIT_USD)}");
    const count = (length: number) => renderToStaticMarkup(createElement(AiTextCount, { id: "x", text: "a".repeat(length) }));
    expect([count(0), count(1799)]).toEqual(["", ""]);
    expect(count(1800)).toContain("1,800 of 2,000 characters");
    expect(count(2000)).not.toContain("text-destructive");
    expect(count(2001)).toContain("text-destructive");
    expect(count(2001)).toContain("2,001 of 2,000 characters. Shorten it to go on.");
  });

  it("no duplicate ids, no clickable badges, labelled prompt-template inputs, sentence-case tabs", () => {
    const ids = [...PAGE.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(PAGE).not.toContain("ai-field-9");
    expect(PAGE).not.toMatch(/<Badge[^>]*onClick/);
    expect(PAGE).toContain("<legend");
    expect(PAGE).toContain("<Checkbox");
    for (const id of ["ai-template-key", "ai-template-name", "ai-template-text"]) expect(PAGE).toContain(`htmlFor="${id}"`);
    expect(PAGE).toContain("Provider and guardrails");
    const code = PAGE.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
    expect(code).not.toMatch(/Prompt Templates|Usage &amp; Cost|Saving\.\.\.| -- /);
  });
});
