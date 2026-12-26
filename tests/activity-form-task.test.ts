import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

// One to-do list (owner, 23 Dec 2026): an activity is what has happened, a task is what is still to do.
// The activity form has no due date and offers a task instead; an older follow-up keeps its date.

const session = vi.hoisted(() => ({ user: null as Record<string, unknown> | null }));
vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard/activities", useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: session.user }) }));
vi.mock("@/hooks/use-object-metadata", () => ({ useObjectMetadata: () => ({ metadata: null, loading: false, error: null, retry: vi.fn() }) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));

import { DialogsProvider } from "@/components/common/dialogs-provider";
import { EditorDraftProvider } from "@/providers/editor-draft-provider";
import { ActivityForm } from "@/app/dashboard/activities/activity-form";

const person = (modules: Record<string, string> = {}) => ({ id: "u1", tenantId: "t1", role: { permissions: { modules } } });
const render = (initialData?: Record<string, unknown>) => renderToStaticMarkup(createElement(EditorDraftProvider, null, createElement(DialogsProvider, null, createElement(ActivityForm, { initialData }))));

beforeEach(() => { session.user = person(); });

describe("the activity form", () => {
  it("a new activity has no due date and offers a task", () => {
    const html = render({ leadId: "l1" });
    expect(html).not.toContain("Due Date");
    expect(html).toContain("Add a task");
    expect(html).toContain("Outcome");
  });

  it("an older follow-up keeps its due date when it is edited; other activities have none", () => {
    expect(render({ id: "a1", dueAt: "2026-12-28T05:00:00.000Z" })).toContain("Due Date (optional)");
    const plain = render({ id: "a2", dueAt: null });
    expect(plain).not.toContain("Due Date");
    expect(plain).not.toContain("Add a task");
  });

  it("offers a task only to someone who may add tasks", () => {
    session.user = person({ tasks: "read" });
    expect(render()).not.toContain("Add a task");
  });
});

describe("around the form", () => {
  const read = (file: string) => readFileSync(file, "utf8");
  it("My day still lists follow-ups that are due", () => {
    expect(read("src/components/dashboard/my-day.tsx")).toContain('title="Follow-ups due"');
  });
  it("the form builder offers a due date for tasks, not for activities, and still names an old one", () => {
    const editor = read("src/components/forms/form-editor.tsx");
    const activity = editor.slice(editor.indexOf("    activity: ["), editor.indexOf("    task: ["));
    expect(activity).not.toContain("dueAt");
    expect(editor).toContain('value="activity.dueAt">Due date<');
  });
});
