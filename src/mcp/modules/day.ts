import { z } from "zod";
import { appBaseUrlString } from "@/lib/app-url";
import { withOpenLinks } from "@/lib/server/mcp/open-links";
import { getMyDay } from "@/lib/server/my-day";
import { listTasksPageForTenant } from "@/lib/server/tasks";
import { compact, pageInput, pageOf } from "@/mcp/inputs";
import { activityShape, leadShape, opportunityShape, taskShape } from "@/mcp/shapes";
import { defineTool, type McpModule } from "@/mcp/types";

type User = any;
type TaskFilters = NonNullable<Parameters<typeof listTasksPageForTenant>[1]>;

// The quick views of the CRM's Tasks page, with the same conditions.
const TO_DO = {
  open: { open: true },
  overdue: { due: "overdue" },
  today: { due: "today" },
  upcoming: { due: "upcoming" },
  completed: { due: "completed" },
  all: {},
} as const satisfies Record<string, TaskFilters>;
type ToDo = keyof typeof TO_DO;
const TO_DO_KEYS = Object.keys(TO_DO) as [ToDo, ...ToDo[]];

export const dayModule: McpModule = {
  key: "day",
  label: "My day and to-do list",
  tools: [
    defineTool({
      name: "my_day",
      title: "My day",
      description: "What the signed-in person has to do today, as on the CRM's My day: overdue tasks, tasks due today, follow-ups due, their leads of the last 7 days and their open opportunities by closing date. The first 5 of each, with the total. Also their targets for this week and month, and how many of their people reached theirs (check_targets has the details).",
      version: 1, level: "read", callers: ["PERSON"],
      permission: { none: "Each part follows the role's level for tasks, activities, leads and opportunities." },
      input: z.strictObject({}),
      async run({ caller, reader }) {
        const day = await getMyDay(reader);
        const part = (page: typeof day.overdue, shape: (row: any) => unknown) => page && { total: page.meta.total, first: page.data.map(shape) };
        const linked = async (page: typeof day.overdue) => page && { ...page, data: await withOpenLinks(reader, page.data as any[]) as typeof page.data };
        const parts = {
          overdueTasks: part(await linked(day.overdue), (row) => taskShape(row)),
          tasksDueToday: part(await linked(day.today), (row) => taskShape(row)),
          followUpsDue: part(await linked(day.followUps), (row) => activityShape(caller, row, 500)),
          newLeads: part(day.newLeads, (row) => leadShape(caller, row)),
          openOpportunities: part(await linked(day.pipeline), (row) => opportunityShape(caller, row)),
        };
        const targets = day.targets.map((item) => compact({
          target: item.name, counts: item.counts, period: item.label, daysLeft: item.daysLeft, ...(item.goal ? { result: item.value, toReach: item.goal, unit: item.unit, shareReachedPercent: item.share } : {}),
          nextReward: item.next && { atPercent: item.next.percent, resultNeeded: item.next.needs, points: item.next.points, badge: item.next.badge }, peopleReached: item.people && `${item.people.reached} of ${item.people.total}`,
          url: `${appBaseUrlString()}/dashboard/targets/${item.targetId}?period=${item.periodType}&start=${item.periodStart}`,
        }));
        const names = { overdueTasks: "tasks", tasksDueToday: "tasks", followUpsDue: "follow-ups", newLeads: "leads", openOpportunities: "opportunities" };
        const closed = [...new Set(Object.entries(names).filter(([key]) => !parts[key as keyof typeof parts]).map(([, name]) => name))];
        const ids = [day.overdue, day.today, day.followUps, day.newLeads, day.pipeline].flatMap((page) => page?.data ?? []).map((row: any) => row.id as string);
        return {
          data: { day: day.day, timeZone: day.timeZone, ...compact(parts), ...(targets.length ? { targets } : {}), ...(closed.length ? { notOpenToThisAccount: closed } : {}), url: `${appBaseUrlString()}/dashboard` },
          recordType: "MIXED", recordIds: [...new Set(ids)],
        };
      },
    }),
    defineTool({
      name: "my_todo",
      title: "My to-do list",
      description: "The signed-in person's own tasks, soonest due first, with how many are open, overdue, due today, upcoming and completed. Without a choice, the open ones. Approvals aren't tasks: they are on the CRM's Approvals page.",
      version: 1, level: "read", callers: ["PERSON"], permission: { module: "tasks", need: "read" },
      choices: ["show"],
      input: z.strictObject({ show: z.enum(TO_DO_KEYS).default("open"), ...pageInput }),
      async run({ reader }, input) {
        const mine = (key: ToDo, page: number, limit: number) => listTasksPageForTenant(reader as User, { ownerId: reader.id, ...TO_DO[key], strict: true }, page, limit);
        const [found, ...totals] = await Promise.all([mine(input.show, input.page, input.limit), ...TO_DO_KEYS.map(async (key) => [key, (await mine(key, 1, 1)).meta.total] as const)]);
        return {
          data: { counts: Object.fromEntries(totals), show: input.show, ...pageOf(found.meta), tasks: (await withOpenLinks(reader, found.data)).map((row) => taskShape(row)), url: `${appBaseUrlString()}/dashboard/tasks${input.show === "open" ? "" : `?view=${input.show}`}` },
          recordType: "TASK", recordIds: found.data.map((row: any) => row.id),
        };
      },
    }),
  ],
  prompts: [
    {
      name: "plan_my_day", title: "Plan my day", description: "What to do first today, from your tasks, follow-ups and new leads.",
      callers: ["PERSON"], tools: ["my_day", "my_todo"],
      text: () => "Plan my day in the CRM. Use my_day, and my_todo with show \"overdue\". Give me one short list in the order I should work: overdue first, then what is due today, then new leads nobody has contacted. For each line say who it is about, what to do and why, with its link. Don't change anything.",
    },
  ],
};
