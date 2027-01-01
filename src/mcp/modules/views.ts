import { z } from "zod";
import { changeView, countTabs, createView, openTab, openViews, tabFilters, tabModuleLabel, viewUrl, type ViewModule } from "@/lib/server/mcp/views";
import { withOpenLinks } from "@/lib/server/mcp/open-links";
import { compact, filtersInput, pageInput, pageOf, plainId } from "@/mcp/inputs";
import { activityShape, leadShape, opportunityShape, taskShape } from "@/mcp/shapes";
import { defineTool, ToolError, type McpModule, type ToolContext } from "@/mcp/types";

const VIEWS_PER_PAGE = 10;
const permission = { module: "views", need: "read" } as const;

const change = { module: "views", need: "write" } as const;
const viewName = z.string().trim().min(2).max(120);
const RECORDS = z.enum(["LEADS", "OPPORTUNITIES", "ACTIVITIES", "TASKS"]);
const tabInput = {
  filters: filtersInput.filters.describe("Conditions, as in the list tools. An owner of \"@me\" or \"@myteam\" follows whoever opens the view; tasks also take due (today, overdue, upcoming, completed)."),
  match: z.enum(["all", "any"]).optional().describe("Whether every condition must be true (default) or any of them"),
  sort: z.string().regex(/^[A-Za-z]{1,40}$/).optional().describe("A field such as createdAt, score, amount or dueAt"),
  direction: z.enum(["asc", "desc"]).optional(),
};

/** What was saved, with how many records each tab holds for this person now. */
async function viewAnswer({ caller, reader }: ToolContext, saved: any, done: string) {
  const view = (await openViews(reader)).find((item) => item.id === saved.id);
  if (!view) return { data: { done, view: { id: saved.id, url: viewUrl(saved.id) } }, count: 0 };
  const counts = await countTabs(caller, reader, view.tabs);
  const shared = view.scope !== "PRIVATE";
  return {
    data: compact({
      done, view: { id: view.id, name: view.name, tabs: view.tabs.map((tab: any, index: number) => ({ id: tab.id, name: tab.name, records: tabModuleLabel(tab), ...counts[index] })), url: viewUrl(view.id) },
      note: shared ? "This view is shared: everyone it is shared with sees the change." : "Only its owner sees this view. Sharing it is done in the CRM.",
    }),
    count: 0,
  };
}

const SHAPES: Record<ViewModule, { type: string; shape: (caller: ToolContext["caller"], row: any) => unknown }> = {
  LEADS: { type: "LEAD", shape: leadShape },
  OPPORTUNITIES: { type: "OPPORTUNITY", shape: opportunityShape },
  ACTIVITIES: { type: "ACTIVITY", shape: (caller, row) => activityShape(caller, row) },
  TASKS: { type: "TASK", shape: (_caller, row) => taskShape(row) },
};

export const viewsModule: McpModule = {
  key: "views",
  label: "Views",
  tools: [
    defineTool({
      name: "list_views",
      title: "List views",
      description: "The Smart Views the signed-in person can open, 10 to a page. A view is a set of tabs, each a filtered list of leads, opportunities, activities or tasks; every tab comes with how many of its records this person can see. Open one with open_view_tab.",
      version: 1, level: "read", callers: ["PERSON"], permission,
      input: z.strictObject({ page: pageInput.page }),
      async run({ caller, reader }, { page }) {
        const all = await openViews(reader);
        const views = all.slice((page - 1) * VIEWS_PER_PAGE, page * VIEWS_PER_PAGE);
        const counts = await countTabs(caller, reader, views.flatMap((view) => view.tabs));
        return {
          data: {
            total: all.length, page, pages: Math.max(1, Math.ceil(all.length / VIEWS_PER_PAGE)),
            views: views.map((view) => compact({
              id: view.id, name: view.name, mine: view.ownerId === reader.id, pinned: view.isPinned || null, default: view.isDefault || null,
              tabs: view.tabs.map((tab: any) => ({ id: tab.id, name: tab.name, records: tabModuleLabel(tab), ...counts.shift()! })),
              url: viewUrl(view.id),
            })),
          },
          count: 0,
        };
      },
    }),
    defineTool({
      name: "open_view_tab",
      title: "Open a view's tab",
      description: "One page of the records in a tab of a Smart View, in the view's own order, with the tab's filters: only those the signed-in person can open.",
      version: 1, level: "read", callers: ["PERSON"], permission,
      input: z.strictObject({ view: plainId("The view's id, from list_views"), tab: plainId("The tab's id; without it, the first tab").optional(), ...pageInput }),
      async run({ caller, reader }, input) {
        const view = (await openViews(reader)).find((item) => item.id === input.view);
        if (!view) throw new Error("VIEW_NOT_FOUND");
        const tab = input.tab ? view.tabs.find((item: any) => item.id === input.tab) : view.tabs[0];
        if (!tab) throw new Error("VIEW_TAB_NOT_FOUND");
        const ready = await openTab(caller, reader, tab);
        if (ready.closed !== null) throw new ToolError(ready.closed);
        const found = await ready.read(input.page, input.limit);
        const { type, shape } = SHAPES[ready.module];
        const rows = ready.module === "LEADS" ? found.data : await withOpenLinks(reader, found.data as any[]);
        return {
          data: { view: view.name, tab: tab.name, records: tabModuleLabel(tab), ...tabFilters(tab), ...pageOf(found.meta), rows: rows.map((row) => shape(caller, row)), url: viewUrl(view.id, tab.id) },
          recordType: type, recordIds: found.data.map((row) => row.id),
        };
      },
    }),
    defineTool({
      name: "create_view",
      title: "Save a view",
      description: "Save filters as a Smart View, private to the signed-in person: one or more tabs, each a filtered list of leads, opportunities, activities or tasks. A condition a view can't hold is refused by name and nothing is saved; tell the person instead of leaving it out. Sharing is done in the CRM.",
      version: 1, level: "everyday", callers: ["PERSON"], permission: change,
      input: z.strictObject({ name: viewName, tabs: z.array(z.strictObject({ name: z.string().trim().min(1).max(80), records: RECORDS, ...tabInput })).min(1).max(10) }),
      run: async (context, input) => viewAnswer(context, await createView(context, input as any), "The view was saved."),
    }),
    defineTool({
      name: "update_view",
      title: "Change a view",
      description: "Rename a Smart View, change the name, filters or order of its tabs, or add a tab. Only the view's owner or an admin can. New filters replace the tab's old ones; open_view_tab shows them.",
      version: 1, level: "everyday", overwrites: true, callers: ["PERSON"], permission: change,
      input: z.strictObject({
        view: plainId("The view's id, from list_views"), name: viewName.optional(),
        tabs: z.array(z.strictObject({ tab: plainId("The tab to change; leave out to add a new tab").optional(), name: z.string().trim().min(1).max(80).optional(), records: RECORDS.optional().describe("For a new tab"), ...tabInput })).min(1).max(10).optional(),
      }),
      async run(context, { view, ...changes }) {
        if (!changes.name && !changes.tabs) throw new ToolError("Say what to change.");
        return viewAnswer(context, await changeView(context, view, changes as any), "The view was changed.");
      },
    }),
  ],
};
