/** Whether somebody planned to follow up a lead or an opportunity: a filter of the lists, views and smart lists. */
export const NEXT_TASK_STATES = ["NONE", "PLANNED", "OVERDUE"] as const;
export type NextTaskState = (typeof NEXT_TASK_STATES)[number];
export const NEXT_TASK_OPTIONS: Array<{ value: NextTaskState; label: string }> = [
    { value: "NONE", label: "No open task" },
    { value: "PLANNED", label: "Planned" },
    { value: "OVERDUE", label: "Overdue" },
];

/** OVERDUE as soon as one open task is late, whoever has to do it. A task without a date counts as planned. */
export const nextTaskStateSql = (table: '"Lead"' | '"Opportunity"', link: "leadId" | "opportunityId") =>
    `(select case when count(*) = 0 then 'NONE' when bool_or(t."dueAt" < now()) then 'OVERDUE' else 'PLANNED' end from "Task" t where t."tenantId" = ${table}."tenantId" and t."${link}" = ${table}.id and t.status in ('OPEN', 'IN_PROGRESS'))`;
