import { z } from "zod";
import { countTabs, openTab, openViews, tabModuleLabel, viewUrl, type ViewModule } from "@/lib/server/mcp/views";
import { withOpenLinks } from "@/lib/server/mcp/open-links";
import { compact, pageInput, pageOf, plainId } from "@/mcp/inputs";
import { activityShape, leadShape, opportunityShape, taskShape } from "@/mcp/shapes";
import { defineTool, ToolError, type McpModule, type ToolContext } from "@/mcp/types";

const VIEWS_PER_PAGE = 10;
const permission = { module: "views", need: "read" } as const;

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
      description: "One page of the records in a tab of a Smart View, in the view's own order: only those the signed-in person can open.",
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
          data: { view: view.name, tab: tab.name, records: tabModuleLabel(tab), ...pageOf(found.meta), rows: rows.map((row) => shape(caller, row)), url: viewUrl(view.id, tab.id) },
          recordType: type, recordIds: found.data.map((row) => row.id),
        };
      },
    }),
  ],
};
