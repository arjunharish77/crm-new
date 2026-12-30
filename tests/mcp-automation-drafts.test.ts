import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { branchIdForLabel, layoutWorkflow, nodeAllowedForScope, NODE_TYPES, normalizeMultiIfElseBranches } from "@/app/dashboard/automations-v2/[id]/builder-shared";
import { automationNextEdges, assertWorkflowStepsSupported } from "@/lib/repositories/automations-postgres";
import { TRIGGER_NAMES } from "@/lib/server/mcp/automation-catalogue";
import { branchId, buildWorkflow, LIMITS, readSteps, readWorkflow, STEP_HELP, STEP_LABELS, stepHelp, STEP_NAMES, versionOf, type Catalogue, type FieldOfRecord, type Workflow } from "@/lib/server/mcp/automation-steps";
import { automationDraftsModule } from "@/mcp/modules/automation-drafts";

const field = (key: string, kind: FieldOfRecord["kind"], canSet = true, options?: string[]): [string, FieldOfRecord] => [key, { field: key, label: key, kind, canSet, ...(options ? { options: options.map((value) => ({ value, label: `${value} label` })) } : {}) }];
const catalogue: Catalogue = {
  fields: new Map([field("lead.status", "choice", true, ["NEW", "CONTACTED"]), field("lead.source", "text"), field("lead.score", "number", false), field("lead.ownerId", "person", false), field("lead.visit", "date"), field("lead.vip", "yes_no"), field("opportunity.amount", "number")]),
  applicationStages: new Set(["Applied", "Documents received"]), steps: new Set(STEP_NAMES), currentRecord: "lead", taskGoesTo: "the lead's owner", shows: { tags: true, tasks: true, ownerOf: new Set(["lead", "opportunity"]), activity: (type) => type === "a1" }, ownerOf: new Set(["lead"]), people: new Map([["u1", "Asha"]]), stages: new Map([["s1", "Admission: Applied"]]), activityTypes: new Map([["a1", "Follow up"]]),
  emailTemplates: new Map([["e1", { id: "e1", name: "Welcome", version: 2, subject: "Hello", purpose: "MARKETING" }]]),
  whatsAppTemplates: new Map([["w1", { id: "w1", name: "hello", language: "en", text: "Hi {{1}}, see you {{2}}", blanks: [{ key: "body.1", label: "Blank 1" }, { key: "body.2", label: "Blank 2" }], defaults: { "body.1": { source: "lead.name", fallback: "there" } } }]]),
};
const EVERY = [
  { step: "wait", amount: 2, unit: "days", onlyBetween: { from: "09:00", until: "18:00" } }, { step: "set_fields", values: [{ field: "lead.status", value: "CONTACTED" }, { field: "lead.vip", value: true }] }, { step: "add_tag", tag: "Hot", name: "Mark as hot" }, { step: "remove_tag", tag: "Cold" },
  { step: "change_stage", stageId: "s1" }, { step: "assign_owner", userId: "u1" }, { step: "auto_assign" }, { step: "create_task", title: "Call them", priority: "HIGH", userId: "u1" }, { step: "log_activity", activityTypeId: "a1", notes: "Welcomed" }, { step: "notify_person", userId: "u1", title: "New lead", message: "Have a look" },
  { step: "send_email", templateId: "e1" }, { step: "send_whatsapp", templateId: "w1", blanks: [{ blank: "body.2", text: "Monday" }] },
  { step: "wait_for_email", until: "opened_or_clicked", amount: 3, unit: "days", engaged: [{ step: "stop", reason: "They answered" }], notEngaged: [
    { step: "if", match: "any", conditions: [{ field: "lead.status", operator: "in", value: ["NEW"] }, { field: "lead.score", operator: "greater_than", value: 5 }, { field: "lead.source", operator: "contains_data" }], yes: [{ step: "add_tag", tag: "Quiet" }], no: [] },
  ] },
];
const build = (steps: unknown[], old?: Pick<Workflow, "nodes" | "edges">) => buildWorkflow(readSteps(steps), catalogue, "LEAD_CREATED", old);
const refusal = (steps: unknown[]) => { try { build(steps); return "saved"; } catch (error) { return (error as Error).message; } };
const nest = (depth: number): unknown[] => (depth ? [{ step: "if", conditions: [{ field: "lead.source", value: "x" }], yes: nest(depth - 1), no: [] }] : [{ step: "stop" }]);

describe("what the builder opens", () => {
  const workflow = build(EVERY);
  it("has the builder's own shape: names, places, lines and branches", () => {
    expect(workflow.config).toMatchObject({ currentValues: true, maxStepsPerRun: 100 });
    expect(new Set(workflow.nodes.map((node) => node.id)).size).toBe(workflow.nodes.length);
    for (const node of workflow.nodes) expect(node).toMatchObject({ type: "expressive", data: { nodeId: node.id, label: expect.any(String), type: expect.any(String) } });
    for (const edge of workflow.edges) expect(edge).toMatchObject({ id: `${edge.source}-${edge.target}`, type: "smoothstep", markerEnd: { type: "arrowclosed" } });
    // Every step but the first has exactly one line in.
    expect(workflow.edges.map((edge) => edge.target).sort()).toEqual(workflow.nodes.slice(1).map((node) => node.id).sort());
    expect(branchId("wait_for_engagement-1", "No engagement")).toBe(branchIdForLabel("wait_for_engagement-1", "No engagement"));
    expect(() => assertWorkflowStepsSupported(workflow)).not.toThrow();
  });
  it("stays as it is when the builder opens it", () => {
    expect(layoutWorkflow(workflow.nodes as never, workflow.edges as never)).toEqual(workflow.nodes);
    expect(normalizeMultiIfElseBranches(workflow.nodes as never, workflow.edges as never)).toEqual({ nodes: workflow.nodes, edges: workflow.edges });
  });
  it("uses the builder's names and only steps it offers", () => {
    expect(STEP_LABELS).toEqual(Object.fromEntries(NODE_TYPES.map((entry) => [entry.type, entry.label])));
    const leadOnly = build(EVERY.filter((step) => step.step !== "change_stage"));
    for (const node of leadOnly.nodes) if (node.data.type !== "branch") expect(nodeAllowedForScope(String(node.data.type), "lead"), String(node.data.type)).toBe(true);
  });
  it("sends a run down the right path", () => {
    const node = workflow.nodes.find((entry) => entry.data.type === "condition")!;
    const next = (record: Record<string, unknown>) => automationNextEdges(workflow.edges, node.id, record, node.data).map((edge: any) => edge.label);
    expect(next({ lead: { status: "NEW" } })).toEqual(["Yes"]);
    expect(next({ lead: { status: "CONTACTED", score: 1 } })).toEqual(["No"]);
  });
});

describe("reading a workflow back", () => {
  it("gives the same steps, and saving them again changes nothing", () => {
    const first = build(EVERY);
    const read = readWorkflow(first, catalogue);
    expect(read.writable).toEqual(readSteps(EVERY));
    // What get_automation shows can be sent back as it is.
    expect(buildWorkflow(readSteps(read.steps), catalogue, "LEAD_CREATED", first)).toEqual(first);
  });
  it("keeps the ids of the steps that stay, for the runs that wait at them", () => {
    const first = build([{ step: "wait", amount: 1, unit: "days" }, { step: "add_tag", tag: "A" }, { step: "add_tag", tag: "B" }]);
    const second = build([{ step: "wait", amount: 3, unit: "days" }, { step: "add_tag", tag: "B" }, { step: "stop" }], first);
    const id = (workflow: typeof first, fits: (data: any) => boolean) => workflow.nodes.find((node) => fits(node.data))?.id;
    expect(second.nodes[0].id).toBe(first.nodes[0].id);
    expect(id(second, (data) => data.type === "wait")).toBe(id(first, (data) => data.type === "wait"));
    expect(id(second, (data) => data.value === "B")).toBe(id(first, (data) => data.value === "B"));
  });
  const saved = (data: Record<string, unknown>, more: { nodes?: any[]; edges?: any[] } = {}) => ({ nodes: [{ id: "t", data: { type: "trigger" } }, { id: "x", data }, ...(more.nodes ?? [])], edges: [{ source: "t", target: "x" }, ...(more.edges ?? [])] });
  it("names a step that sends data out by its kind only, and can't write it", () => {
    const read = readWorkflow(saved({ type: "webhook", label: "Post to partner", url: "https://partner.example/in", headers: { "X-Partner": "zorb" }, secret: "zorb" }, { nodes: [{ id: "y", data: { type: "call_app_action", label: "zorb", appId: "zorb" } }], edges: [{ source: "x", target: "y" }] }), catalogue);
    expect(read.steps).toEqual([{ step: "not_available", means: "Webhook" }, { step: "not_available", means: "Call app action" }]);
    expect(read.writable).toBeNull();
  });
  it("shows nothing of a condition or a change on a field that isn't open, in the words for one that doesn't exist", () => {
    for (const key of ["lead.zorbhidden", "lead.gone"]) {
      const condition = readWorkflow(saved({ type: "condition", label: "If/else", conditions: [{ field: key, operator: "equals", value: "zorb" }] }), catalogue);
      expect(condition.steps).toEqual([{ step: "if", match: "all", conditions: [{ field: "a field that isn't available here" }], yes: [], no: [] }]);
      const update = readWorkflow({ ...saved({ type: "update_lead", updates: [{ field: key, value: "zorb" }] }), config: { exitConditions: [{ field: key, operator: "equals", value: "zorb" }] } }, catalogue);
      expect(JSON.stringify(update)).not.toContain("zorb");
      expect([condition.writable, update.writable]).toEqual([null, null]);
    }
  });
  it("doesn't take an email written in the step, a typed address or a chosen number for something it can write", () => {
    const own = readWorkflow(saved({ type: "send_email", channel: "EMAIL", to: "zorb@smoke.invalid", subject: "zorb", message: "zorb" }), catalogue);
    expect(own.steps).toEqual([{ step: "not_available", means: "Send Email / Notify" }]);
    const withAddress = readWorkflow(saved({ type: "send_email", label: "Send Email / Notify", channel: "EMAIL", contentMode: "TEMPLATE", templateId: "e1", emailCategory: "MARKETING", to: "zorb@smoke.invalid" }), catalogue);
    const withNumber = readWorkflow(saved({ type: "send_whatsapp_template", label: "Send WhatsApp template", templateId: "w1", numberId: "zorb", variables: { "body.2": { source: "lead.zorb" } } }), catalogue);
    for (const read of [withAddress, withNumber]) { expect(read.writable).toBeNull(); expect(JSON.stringify(read)).not.toContain("zorb"); }
  });
  it("says so when paths come together, run side by side or hang loose, and never runs in circles", () => {
    const tag = (id: string) => ({ id, data: { type: "tag_lead", label: "Tag lead", value: id } });
    const joined = readWorkflow({ nodes: [{ id: "t", data: { type: "trigger" } }, tag("a"), tag("b"), tag("c")], edges: [{ source: "t", target: "a" }, { source: "t", target: "b" }, { source: "a", target: "c" }, { source: "b", target: "c" }] }, catalogue);
    const circle = readWorkflow({ nodes: [{ id: "t", data: { type: "trigger" } }, tag("a"), tag("b")], edges: [{ source: "t", target: "a" }, { source: "a", target: "b" }, { source: "b", target: "a" }] }, catalogue);
    const loose = readWorkflow({ nodes: [{ id: "t", data: { type: "trigger" } }, tag("a")], edges: [] }, catalogue);
    for (const read of [joined, circle, loose]) { expect(read.writable).toBeNull(); expect(JSON.stringify(read.steps)).toContain("not_available"); }
    for (const broken of [null, {}, { nodes: "x" }, { nodes: [null, {}], edges: [null] }]) expect(readWorkflow(broken, catalogue).steps).toEqual([]);
  });
});

describe("who goes on where, when a step changes", () => {
  const cat: Catalogue = { ...catalogue, emailTemplates: new Map(["A", "B", "C"].map((id) => [id, { id, name: id, version: 1, subject: id, purpose: "MARKETING" }])) };
  const make = (steps: unknown[], old?: Workflow) => buildWorkflow(readSteps(steps), cat, "LEAD_CREATED", old);
  const mail = (templateId: string) => ({ step: "send_email", templateId }), wait = (amount: number) => ({ step: "wait", amount, unit: "days" }), tag = (value: string) => ({ step: "add_tag", tag: value });
  const ids = (workflow: Workflow) => workflow.nodes.slice(1).map((node) => node.id);
  const old = make([wait(1), mail("A"), wait(2), mail("B")]);
  it("never gives another message the id of one that is gone", () => {
    const [first, , second, last] = ids(old);
    // The reviewer's case: email A goes, email C comes at the end.
    const next = ids(make([wait(1), wait(2), mail("B"), wait(30), mail("C")], old));
    expect(next.slice(0, 3)).toEqual([first, second, last]);
    for (const id of next.slice(3)) expect(ids(old)).not.toContain(id);
    // Another template in the very same place is another message too.
    expect(ids(old)).not.toContain(ids(make([wait(1), mail("C"), wait(2), mail("B")], old))[1]);
  });
  it("keeps the id of a changed step only in its own place", () => {
    const tags = make([tag("a"), wait(1), tag("b")]);
    const [a, w, b] = ids(tags);
    expect(ids(make([tag("a"), wait(5), tag("b")], tags))).toEqual([a, w, b]);
    const moved = ids(make([wait(5), tag("a"), tag("b")], tags));
    expect(moved.slice(1)).toEqual([a, b]);
    expect(moved[0]).not.toBe(w);
    // Into a path that is new: also not.
    const inside = make([tag("a"), { step: "if", conditions: [{ field: "lead.source", value: "x" }], yes: [wait(9)], no: [] }], tags);
    expect(ids(inside)).not.toContain(w);
  });
  it("keeps the order and the name a step has without losing who waits there", () => {
    const two = make([mail("A"), wait(1), mail("B")]);
    const [first, , last] = ids(two);
    const swapped = ids(make([mail("B"), wait(1), mail("A")], two));
    expect([swapped[0] === last && swapped[2] === first, new Set(swapped).size]).toEqual([false, 3]);
    expect(ids(make([{ ...mail("A"), name: "Greeting" }, wait(1), mail("B")], two))).toEqual(ids(two));
  });
  it("keeps the names a person gave the paths and the start, and says them", () => {
    const first = make([{ step: "if", conditions: [{ field: "lead.source", value: "x" }], yes: [tag("a")], no: [] }]);
    for (const node of first.nodes) if (node.data.type === "branch" && node.data.label === "Yes") node.data.label = "Hot leads"; else if (node.data.type === "trigger") Object.assign(node.data, { label: "New enquiry" });
    const read = readWorkflow(first, cat);
    expect([read.steps[0].means, !!read.writable]).toEqual(['the path Yes is called "Hot leads"', true]);
    const labels = (workflow: Workflow) => workflow.nodes.filter((node) => ["branch", "trigger"].includes(String(node.data.type))).map((node) => node.data.label);
    expect(labels(make([...read.steps], first))).toEqual(["New enquiry", "Hot leads", "No"]);
    expect(labels(make([{ step: "if", conditions: [{ field: "lead.source", value: "y" }], yes: [], no: [tag("b")] }], first))).toEqual(["New enquiry", "Hot leads", "No"]);
    expect(labels(buildWorkflow(readSteps(read.steps), cat, "LEAD_UPDATED", first))[0]).toBe("Trigger");
  });
});

describe("steps about an application", () => {
  const cat: Catalogue = { ...catalogue, fields: new Map([...catalogue.fields, field("application.customFields.abc_id", "text"), field("application.customFields.fee_done", "yes_no"), field("application.stageName", "choice", false, ["Applied"])]) };
  const make = (steps: unknown[], old?: Workflow) => buildWorkflow(readSteps(steps), cat, "APPLICATION_UPDATED", old);
  const steps = [{ step: "set_fields", values: [{ field: "application.customFields.abc_id", value: "77" }, { field: "application.customFields.fee_done", value: true }] }, { step: "clear_field", field: "application.customFields.abc_id" }, { step: "clear_field", field: "lead.source" }, { step: "change_application_stage", stage: "Documents received" }];
  it("are saved as the builder saves them, and read back the same", () => {
    const saved = make(steps);
    expect(saved.nodes.slice(1).map((node) => node.data)).toMatchObject([
      { type: "update_application", label: "Update application", updates: [{ field: "customFields.abc_id", value: "77" }, { field: "customFields.fee_done", value: "true" }] },
      { type: "clear_field", field: "application.customFields.abc_id" }, { type: "clear_field", field: "source" }, { type: "change_application_stage", stageName: "Documents received" },
    ]);
    const read = readWorkflow(saved, cat);
    expect(read.writable).toEqual(readSteps(steps));
    expect(make(read.steps, saved)).toEqual(saved);
    expect(() => assertWorkflowStepsSupported(saved)).not.toThrow();
    for (const node of saved.nodes) for (const scope of ["application", "portal"]) expect(nodeAllowedForScope(String(node.data.type), scope)).toBe(true);
  });
  it("another stage is another setting, not another name for the same one", () => {
    const [first, second] = ["Applied", "Documents received"].map((stage) => make([{ step: "change_application_stage", stage }]));
    expect(versionOf(first.nodes[1].data)).not.toBe(versionOf({ ...second.nodes[1].data, nodeId: first.nodes[1].data.nodeId }));
  });
  it("refuse what isn't there, and don't show a closed field", () => {
    const why = (step: unknown) => { try { make([step]); return "saved"; } catch (error) { return (error as Error).message; } };
    expect(why({ step: "change_application_stage", stage: "Nowhere" })).toContain("applicationStages");
    expect(why({ step: "set_fields", values: [{ field: "application.stageName", value: "Applied" }] })).toContain("can't be set");
    expect(why({ step: "set_fields", values: [{ field: "application.customFields.abc_id", value: "x" }, { field: "lead.source", value: "x" }] })).toContain("more than one record");
    for (const closed of ["lead.status", "lead.score", "lead.nothing", "application.customFields.zorb"]) expect(why({ step: "clear_field", field: closed })).not.toBe("saved");
    const less = readWorkflow(make(steps), { ...catalogue, applicationStages: new Set() });
    expect(JSON.stringify(less)).not.toMatch(/abc_id|77|Documents received/);
    expect(less.writable).toBeNull();
  });
});

describe("a trigger that can be about a lead or an opportunity", () => {
  const either: Catalogue = { ...catalogue, currentRecord: null, taskGoesTo: null };
  const only = (data: Record<string, unknown>) => ({ nodes: [{ id: "t", data: { type: "trigger", label: "Trigger" } }, { id: "x", data }], edges: [{ source: "t", target: "x" }] });
  it("always saves whose owner changes, and doesn't touch a saved step that leaves it open", () => {
    for (const cat of [catalogue, either]) expect(buildWorkflow(readSteps([{ step: "assign_owner", userId: "u1", record: "lead" }]), cat, "CALL_MISSED").nodes[1].data.target).toBe("lead");
    for (const target of ["current", undefined]) {
      const saved = only({ type: "assign_owner", label: "Assign owner", ownerId: "u1", ownerName: "Asha", target });
      expect(readWorkflow(saved, catalogue)).toMatchObject({ steps: [{ record: "lead" }], writable: [{ step: "assign_owner" }] });
      const open = readWorkflow(saved, either);
      expect(open.writable).toBeNull();
      expect(open.steps[0]).toEqual({ step: "assign_owner", userId: "u1", means: "Asha, for the lead or the opportunity, whichever the event is about" });
    }
  });
  it("needs a person for a task, and says who gets one that names nobody", () => {
    const task = [{ step: "create_task", title: "Call back" }];
    expect(() => buildWorkflow(readSteps(task), either, "CALL_MISSED")).toThrow("needs userId for this trigger");
    expect(() => buildWorkflow(readSteps([{ ...task[0], userId: "u1" }]), either, "CALL_MISSED")).not.toThrow();
    expect(stepHelp("create_task", either)).toContain('"userId" is needed for this trigger');
    expect(stepHelp("create_task", catalogue)).toContain('Without "userId" it goes to the lead\'s owner');
    const saved = only({ type: "create_task", label: "Create task", title: "Call back", priority: "MEDIUM" });
    expect(readWorkflow(saved, either)).toMatchObject({ steps: [{ means: "names nobody: it goes to the record's owner if there is one, otherwise to whoever caused the event" }], writable: null });
    expect(readWorkflow(saved, catalogue)).toMatchObject({ steps: [{ means: "for the lead's owner" }] });
  });
});

describe("a role with less than the writer", () => {
  it("sees that there is a step, not what is closed to it, nor the step's name", () => {
    const first = build([{ step: "add_tag", tag: "zorb", name: "zorb" }, { step: "remove_tag", tag: "zorb" }, { step: "assign_owner", userId: "u1", name: "zorb" }, { step: "create_task", title: "zorb", description: "zorb", userId: "u1", name: "zorb" }, { step: "log_activity", activityTypeId: "a1", notes: "zorb", name: "zorb" }, { step: "if", name: "Company is zorb", conditions: [{ field: "lead.source", value: "x" }, { field: "lead.status", value: "NEW" }], yes: [], no: [] }]);
    first.nodes.find((node) => node.data.label === "Yes")!.data.label = "zorb";
    const fields = new Map([...catalogue.fields].filter(([key]) => key !== "lead.source"));
    const less = readWorkflow(first, { ...catalogue, fields, shows: { tags: false, tasks: false, ownerOf: new Set(), activity: () => false } });
    expect(JSON.stringify(less)).not.toMatch(/zorb|Asha|"u1"|"a1"/);
    expect([less.steps.map((step) => step.step), less.writable]).toEqual([["add_tag", "remove_tag", "assign_owner", "create_task", "log_activity", "if"], null]);
    expect(less.steps[0]).toEqual({ step: "add_tag", means: "What it does isn't shown to this account" });
  });
});

describe("what is refused", () => {
  it("every step outside the list, at any depth, in plain words", () => {
    for (const kind of ["webhook", "call_app_action", "run_automation", "call_with_voice_bot", "code", "update_field", "publish", "constructor", "__proto__", 5, null]) {
      for (const steps of [[{ step: kind, url: "https://x.example" }], [{ step: "if", conditions: [{ field: "lead.source", value: "x" }], yes: [{ step: "if", conditions: [{ field: "lead.source", value: "x" }], yes: [], no: [{ step: kind }] }], no: [] }]]) {
        expect(refusal(steps), String(kind)).toMatch(/^Nothing was saved: .*can't be used\. An AI app can write only the steps/);
      }
    }
    expect(refusal(["webhook"])).toContain("isn't a step");
  });
  it("settings that don't belong to the step", () => {
    for (const extra of [{ url: "https://x.example" }, { to: "a@b.example" }, { numberId: "n" }, { isActive: true }]) expect(refusal([{ step: "send_email", templateId: "e1", ...extra }])).toContain("has no setting");
    expect(refusal([{ step: "if", conditions: [{ field: "lead.source", value: "x", code: "1" }], yes: [], no: [] }])).toContain("has no setting");
    expect(refusal([{ step: "create_task", title: "Call {{lead.name}}" }])).toContain("merge field");
    expect(refusal([{ step: "set_fields", values: [{ field: "lead.source", value: "{{lead.phone}}" }] }])).toContain("merge field");
  });
  it("fields, people, stages and templates this account doesn't have, naming nothing about them", () => {
    expect(refusal([{ step: "if", conditions: [{ field: "lead.budget", value: "x" }], yes: [], no: [] }])).toContain('"lead.budget" isn\'t a field that can be used here');
    expect(refusal([{ step: "set_fields", values: [{ field: "lead.budget", value: "x" }] }])).toContain('"lead.budget" isn\'t a field that can be used here');
    expect(refusal([{ step: "set_fields", values: [{ field: "lead.score", value: 5 }] }])).toContain("can't be set by this account");
    for (const step of [{ step: "assign_owner", userId: "u2" }, { step: "assign_owner", userId: "u1", record: "opportunity" }, { step: "notify_person", userId: "u2", title: "x", message: "y" }, { step: "change_stage", stageId: "s2" }, { step: "log_activity", activityTypeId: "a2" }, { step: "send_email", templateId: "e2" }, { step: "send_whatsapp", templateId: "w2" }]) expect(refusal([step]), step.step).toMatch(/^Nothing was saved/);
    const few = { ...catalogue, steps: new Set(["wait"] as const) };
    expect(() => buildWorkflow(readSteps([{ step: "send_email", templateId: "e1" }]), few, "LEAD_CREATED")).toThrow("isn't available to this account");
  });
  it("values of the wrong kind", () => {
    const when = (field: string, operator: string, value?: unknown) => refusal([{ step: "if", conditions: [{ field, operator, ...(value === undefined ? {} : { value }) }], yes: [], no: [] }]);
    expect(when("lead.status", "equals", "new label")).toBe("saved");
    expect(when("lead.status", "equals", "LOST")).toContain("needs one of its options: NEW, CONTACTED");
    expect(when("lead.score", "greater_than", "many")).toContain("needs a number");
    expect(when("lead.visit", "before", "2027-02-30")).toContain("needs a day");
    expect(when("lead.vip", "contains", "true")).toContain("takes equals");
    expect(when("lead.source", "equals")).toContain("needs a value");
    expect(when("lead.source", "equals", ["a", "b"])).toContain("one value");
    expect(when("lead.source", "contains_data", "x")).toContain("takes no value");
    expect(refusal([{ step: "send_whatsapp", templateId: "w1" }])).toContain("body.2");
    expect(refusal([{ step: "send_whatsapp", templateId: "w1", blanks: [{ blank: "body.2", from: "lead.phone" }] }])).toContain("blanks.0.from");
  });
  it("a portal's detail in a WhatsApp blank, unless a portal starts it with that detail", () => {
    const steps = [{ step: "send_whatsapp", templateId: "w1", blanks: [{ blank: "body.2", from: "portal.feeName" }] }];
    expect(refusal(steps)).toMatch(/^Nothing was saved: /);
    // The catalogue holds the details its trigger has.
    const due = { ...catalogue, fields: new Map([...catalogue.fields, ["portal.feeName", catalogue.fields.get("lead.source")!]]) };
    expect(JSON.stringify(buildWorkflow(readSteps(steps), due, "PORTAL_FEE_DUE"))).toContain('"body.2":{"source":"portal.feeName"}');
  });
  it("too many steps, too deep, too long a wait, and steps nobody would reach", () => {
    expect(refusal(Array.from({ length: LIMITS.steps }, () => ({ step: "add_tag", tag: "x" })))).toBe("saved");
    expect(refusal([...Array.from({ length: LIMITS.steps - 1 }, () => ({ step: "add_tag", tag: "x" })), { step: "if", conditions: [{ field: "lead.source", value: "x" }], yes: [{ step: "stop" }], no: [] }])).toContain("too many steps");
    expect(refusal(nest(LIMITS.depth - 1))).toBe("saved");
    expect(refusal(nest(LIMITS.depth))).toContain("too deep");
    expect(refusal([{ step: "wait", amount: 366, unit: "days" }])).toContain("longer than 365 days");
    expect(refusal([{ step: "stop" }, { step: "auto_assign" }])).toContain("Nothing runs after stop");
    expect(refusal([{ step: "if", conditions: [{ field: "lead.source", value: "x" }], yes: [], no: [] }, { step: "auto_assign" }])).toContain("inside its paths");
    expect(refusal([{ step: "wait_for_email", amount: 1, unit: "days", engaged: [], notEngaged: [] }])).toContain("needs a send_email step before it");
  });
});

describe("the tools", () => {
  const { tools } = automationDraftsModule;
  it("can't make anything live: no such input, and no such function in reach", () => {
    const inputs = tools.flatMap((tool) => Object.keys(tool.input.shape));
    expect(inputs.filter((name) => /activ(e|ate)|publish|launch|enrol|start|run|test|schedul|approve|status|delete|archive/i.test(name))).toEqual([]);
    for (const file of ["src/lib/server/mcp/automation-drafts.ts", "src/lib/server/mcp/automation-catalogue.ts", "src/lib/server/mcp/automation-steps.ts", "src/mcp/modules/automation-drafts.ts"]) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/publishAutomation|updateAutomationForTenant|enrollRecords|enrollAudience|transitionJourney|publishJourney|restoreJourney|testAutomation|executeAutomation|runAutomation|deleteAutomation|archiveAutomation|isActive:/);
    }
  });
  it("are for people only, and the ones that write are everyday tools with their modules", () => {
    for (const tool of tools) { expect(tool.callers).toEqual(["PERSON"]); expect(tool.workspaceModules).toContain("AUTOMATIONS"); }
    expect(tools.map((tool) => `${tool.name}:${tool.level}`)).toEqual(["list_automations:read", "get_automation:read", "describe_automation_options:read", "save_automation_draft:everyday", "save_journey_draft:everyday"]);
    expect(tools.at(-1)!.input.safeParse({ name: "x", isActive: true }).success).toBe(false);
  });
  it("keep partners and people without the right out", () => {
    const allowed = (user: any) => tools.filter((tool) => "allowed" in tool.permission && tool.permission.allowed(user)).map((tool) => tool.name);
    const person = (modules: Record<string, unknown>, more = {}) => ({ id: "u", tenantId: "t", role: { permissions: { modules } }, ...more });
    expect(allowed(person({ automations: "none" }))).toEqual([]);
    expect(allowed(person({ automations: "read" }))).toEqual(["list_automations", "get_automation"]);
    expect(allowed(person({ automations: "write" }))).not.toContain("save_journey_draft");
    expect(allowed(person({ automations: "write", journeys: { read: true, create: true } }))).toHaveLength(5);
    expect(allowed(person({ automations: "write", journeys: "full" }, { isPartner: true }))).toEqual([]);
  });
  it("offer no trigger that the CRM never starts, and none of an app or a case", () => {
    expect(TRIGGER_NAMES.filter((name) => /_DATE$|INTERVAL|APP_EVENT|CASE|_ON_OPPORTUNITY/.test(name))).toEqual([]);
    expect(Object.keys(STEP_HELP)).toEqual(STEP_NAMES);
  });
  it("make a version of letters only, the same for the same content", () => {
    expect(versionOf({ a: 1, b: [2] })).toBe(versionOf({ b: [2], a: 1 }));
    expect(versionOf({ a: 1 })).toMatch(/^[a-z]{16}$/);
    expect(versionOf({ a: 1 })).not.toBe(versionOf({ a: 2 }));
  });
});
