import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SETTINGS_PAGES, settingsPageMatches } from "@/lib/settings-pages";
import { CHANNEL_PAGES, MESSAGING_MOVED_HREF, channelProviderHref, templateReviewHref } from "@/app/dashboard/settings/messaging/channel-pages";
import { connectorFixLink } from "@/app/dashboard/settings/integrations/section-health";
import { articleVersionBody } from "@/app/dashboard/settings/service/desk/knowledge-base-tab";
import { differs } from "@/app/dashboard/settings/components/unsaved-guard";

// Release review of the Settings rebuild (24 Dec 2026, review r4): what the rebuild lost or weakened
// against production, and the rule each fix follows.

const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
const SETTINGS = "src/app/dashboard/settings";
const COMMS = "src/components/communications";

describe("Email page: a tab opened again shows today's state", () => {
  const page = read(`${SETTINGS}/messaging/email/page.tsx`);

  it("the page counts how often each tab is opened and hands the count to the tabs that depend on each other", () => {
    expect(page).toContain("onValueChange={tabOpened}");
    for (const tab of ["domains", "senders", "routing"]) expect(page).toContain(`activation={opens.${tab} ?? 0}`);
  });

  it("each of those panels reads again from the second opening on, and only then", () => {
    for (const file of ["senders/email-senders-panel.tsx", "routing/email-routing-panel.tsx"]) {
      const source = read(`${COMMS}/${file}`);
      expect(source).toContain("{ activation = 0 }: { activation?: number } = {}");
      expect(source).toContain("useEffect(() => { if (activation > 1) void load(); }, [activation, load]);");
    }
    const domains = read(`${COMMS}/domains/email-domains-panel.tsx`);
    expect(domains).toContain("if (activation <= 1) return;");
    expect(domains).toMatch(/void loadList\(\);\s+if \(selectedId\) void loadDetail\(selectedId\);/);
  });

  it("the page for people who aren't admins still uses the senders panel without a count", () => {
    expect(read("src/app/dashboard/communications/senders/page.tsx")).toContain("<EmailSendersPanel />");
  });
});

describe("a window that replaced a form in the page asks before typed text is thrown away", () => {
  it("the shared piece registers the editor guard of the window it sits in", () => {
    const guard = read(`${SETTINGS}/components/unsaved-guard.tsx`);
    expect(guard).toContain("useEditorDismissGuard(dirty, pending);");
    // The window runs every registered guard on Escape, a click outside and its close button.
    const dialog = read("src/components/common/standard-dialog.tsx");
    expect(dialog).toContain("onOpenChange={(next) => !next && requestClose()}");
    expect(dialog).toContain("onClick={requestClose}");
    expect(dialog).toContain("if (!guard(requestClose)) return;");
  });

  it("`differs` compares what is typed with what the window opened with", () => {
    expect(differs({ name: "a", config: { port: 587 } }, { name: "a", config: { port: 587 } })).toBe(false);
    expect(differs({ name: "ab" }, { name: "a" })).toBe(true);
    expect(differs(null, undefined)).toBe(false);
  });

  it("the provider, template, AI prompt, external push, export rule and no-marketing dates windows are guarded, and a running save blocks closing", () => {
    const messaging = read(`${SETTINGS}/integrations/section-messaging.tsx`);
    expect(messaging.match(/<UnsavedGuard dirty=\{differs\(draft, opened\)\} pending=\{saving\} \/>/g)).toHaveLength(2);
    expect(read(`${SETTINGS}/messaging/ai-assistant/page.tsx`)).toContain("<UnsavedGuard dirty={differs(editingTemplate, openedTemplate)} pending={savingTemplate} />");
    expect(read(`${SETTINGS}/integrations/section-external-push.tsx`)).toContain("<UnsavedGuard dirty={openedWith !== null && current !== openedWith} pending={savingExternalIntegration} />");
    expect(read(`${SETTINGS}/security/export-rules/page.tsx`)).toContain("<UnsavedGuard dirty={!!fieldKey.trim()} pending={adding} />");
    expect(read(`${SETTINGS}/messaging/sending-limits/page.tsx`)).toContain("<UnsavedGuard dirty={differs(editingWindow.value,");
  });

  it("the permission template window asks before typed changes are lost, and is held while it saves", () => {
    const panel = read(`${SETTINGS}/access/roles/templates-panel.tsx`);
    expect(panel).toContain("<UnsavedGuard dirty={differs({ name, description, isActive, permissions }, opened)} pending={saving} />");
    // Both ways into the window note what it opened with, or an untouched window would ask.
    expect(panel.match(/setOpened\(\{ name: [^\n]*permissions: /g)).toHaveLength(2);
    expect(panel).toContain("<Button onClick={handleSave} isLoading={saving} disabled={saving}>Save template</Button>");
  });

  it("every service desk window says whether it holds unsaved input", () => {
    const shared = read(`${SETTINGS}/service/desk/desk-shared.tsx`);
    expect(shared).toContain("<UnsavedGuard dirty={dirty} pending={saving} />");
    const windows = ["list-tabs.tsx", "queues-tab.tsx", "deadlines-macros-tabs.tsx", "knowledge-base-tab.tsx"].map((file) => read(`${SETTINGS}/service/desk/${file}`)).join("\n");
    const opened = windows.match(/<DeskDialog /g) ?? [];
    expect(opened).toHaveLength(10);
    expect(windows.match(/<DeskDialog [^>]*? dirty=\{/g)).toHaveLength(opened.length);
  });

  it("the routing rule, shared sender and add-domain forms guard themselves, and the Reply-To window is guarded", () => {
    expect(read(`${COMMS}/routing/rule-form.tsx`)).toContain("useEditorDismissGuard(fieldsNow !== openedWith, saving);");
    expect(read(`${COMMS}/senders/shared-sender-form.tsx`)).toContain("useEditorDismissGuard(fieldsNow !== openedWith, !!saving);");
    expect(read(`${COMMS}/domains/add-domain-form.tsx`)).toContain('useEditorDismissGuard(!!domain.trim() || prefix.trim() !== "bounce", !!saving);');
    expect(read(`${COMMS}/senders/email-senders-panel.tsx`)).toContain("<UnsavedGuard dirty={!!replyAddress.trim()} pending={saving} />");
  });

  it("the shared sender form calls its hooks before the early return for a workspace with no verified domain", () => {
    const form = read(`${COMMS}/senders/shared-sender-form.tsx`);
    expect(form.indexOf("useEditorDismissGuard(fieldsNow")).toBeLessThan(form.indexOf("if (!sender && !verified.length)"));
  });
});

describe("links land on the right tab or channel page", () => {
  it("a channel's provider and templates have one address each", () => {
    expect(CHANNEL_PAGES.EMAIL.templates).toBe("/dashboard/settings/messaging/email?section=own-server");
    expect(CHANNEL_PAGES.WHATSAPP.provider).toBe("/dashboard/settings/messaging/whatsapp?section=campaigns");
    expect(CHANNEL_PAGES.SMS.templates).toBe("/dashboard/settings/messaging/sms?section=templates");
    // The tab ids are the ones the pages have.
    expect(read(`${SETTINGS}/messaging/sms/page.tsx`)).toContain('id: "templates"');
    expect(read(`${SETTINGS}/messaging/sms/page.tsx`)).toContain('id: "provider"');
    expect(read(`${SETTINGS}/messaging/whatsapp/page.tsx`)).toContain('id: "campaigns"');
    expect(read(`${SETTINGS}/messaging/email/page.tsx`)).toContain('id: "own-server"');
  });

  it("Approvals: a message template opens its channel's templates, a scoring model opens Model versions", () => {
    expect(templateReviewHref("SMS message template awaiting approval")).toBe(CHANNEL_PAGES.SMS.templates);
    expect(templateReviewHref("WHATSAPP message template awaiting approval")).toBe(CHANNEL_PAGES.WHATSAPP.templates);
    expect(templateReviewHref("EMAIL message template awaiting approval")).toBe(CHANNEL_PAGES.EMAIL.templates);
    expect(templateReviewHref("something else")).toBe(MESSAGING_MOVED_HREF);
    expect(templateReviewHref(null)).toBe(MESSAGING_MOVED_HREF);
    const approvals = read("src/app/dashboard/approvals/page.tsx");
    expect(approvals).toContain('item.entityType === "TEMPLATE" ? templateReviewHref(item.summary)');
    expect(approvals).toContain('href: "/dashboard/settings/automation/lead-scoring?section=models"');
    // The inbox still names the channel first in a template's summary.
    expect(read("src/lib/server/approval-inbox.ts")).toContain("summary: `${row.channel} message template awaiting approval`");
  });

  it("Module health: scoring links open the tab that fixes the problem", () => {
    const health = read("src/lib/server/module-health.ts");
    expect(health).toContain('label: "Set up scoring", href: "/dashboard/settings/automation/lead-scoring?section=self-learning"');
    expect(health).toContain('label: "Review scoring", href: "/dashboard/settings/automation/lead-scoring?section=models"');
    const scoring = read(`${SETTINGS}/automation/lead-scoring/page.tsx`);
    for (const tab of ["self-learning", "models"]) expect(scoring).toContain(`{ value: '${tab}'`);
  });

  it("Connection health: a channel that isn't set up links to that channel's provider", () => {
    const visible = { dataPlatformEnabled: true, telephonyEnabled: true };
    expect(connectorFixLink({ key: "channel_email", status: "not_configured" }, visible)?.href).toBe(CHANNEL_PAGES.EMAIL.provider);
    expect(connectorFixLink({ key: "channel_whatsapp", status: "error" }, visible)?.href).toBe(CHANNEL_PAGES.WHATSAPP.provider);
    expect(connectorFixLink({ key: "channel_sms", status: "degraded" }, visible)?.href).toBe(CHANNEL_PAGES.SMS.provider);
    expect(channelProviderHref("channel_push")).toBe(MESSAGING_MOVED_HREF);
    expect(connectorFixLink({ key: "telephony", status: "error" }, visible)?.href).toBe("/dashboard/settings/integrations?section=phone-system");
  });
});

describe("service desk", () => {
  it("Enter in the queue's Find a person box does not save the window", () => {
    expect(read(`${SETTINGS}/service/desk/queues-tab.tsx`)).toContain('aria-label="Find a person" placeholder="Find a person" value={find} onChange={(event) => setFind(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") event.preventDefault(); }}');
  });

  it("an edited article keeps its visibility; a new one sends none (the server's default applies)", () => {
    const form = { title: " Fee refunds ", body: "Text", categoryId: null };
    expect(articleVersionBody(form, { visibility: "EXTERNAL" })).toEqual({ title: "Fee refunds", body: "Text", categoryId: null, visibility: "EXTERNAL" });
    expect(articleVersionBody(form, { visibility: "INTERNAL" })).toEqual({ title: "Fee refunds", body: "Text", categoryId: null, visibility: "INTERNAL" });
    expect(articleVersionBody(form, null)).toEqual({ title: "Fee refunds", body: "Text", categoryId: null });
  });
});

describe("Integrations › Imports and Email › Senders", () => {
  it("Imports shows rows standing in while the list is read, not an empty list", () => {
    const imports = read(`${SETTINGS}/integrations/section-imports.tsx`);
    expect(imports).toContain("imports.length === 0 && sectionState.imports === 'loading' ? (");
    // The stand-in rows are decided before the empty list is.
    expect(imports.indexOf("sectionState.imports === 'loading'")).toBeLessThan(imports.indexOf('title="No imports yet"'));
    expect(imports).toContain("<TableSkeleton rows={4} columns={10} hasToolbar={false} />");
  });

  it("admins see Senders you can use again, like everyone else", () => {
    const panel = read(`${COMMS}/senders/email-senders-panel.tsx`);
    expect(panel.match(/\{usableSenders\}/g)).toHaveLength(2);
    expect(panel.match(/title="Senders you can use"/g)).toHaveLength(1);
  });
});

describe("Find a setting", () => {
  const found = (term: string) => SETTINGS_PAGES.filter((page) => settingsPageMatches(page, term)).map((page) => page.title);

  it("the old page name and its words find the three channel pages", () => {
    for (const term of ["Email, SMS & WhatsApp", "Email, SMS", "channels", "connector", "provider"]) {
      expect(found(term), term).toEqual(expect.arrayContaining(["Email", "WhatsApp", "SMS"]));
    }
  });

  it("the other renamed pages are still found by their old names", () => {
    expect(found("Frequency limits")).toContain("Sending limits");
    expect(found("Message snippets")).toContain("Snippets");
    expect(found("Service levels")).toContain("Task deadlines");
    for (const term of ["Email domains", "Email senders", "Email routing", "Email credits", "Email alerts", "Email preferences", "Email campaign approvals", "Email setup"]) expect(found(term), term).toContain("Email");
  });
});

describe("usage smoke script", () => {
  it("opens the Usage and limits tab instead of waiting for a heading that is gone", () => {
    const script = read("scripts/ui-usage-limits-smoke.cjs");
    expect(script).toContain("/dashboard/settings/workspace/modules?section=usage");
    expect(script).not.toContain('getByRole("heading", { name: "Usage and limits"');
    expect(read(`${SETTINGS}/workspace/modules/page.tsx`)).toContain('{ id: "usage", label: "Usage and limits"');
  });
});
