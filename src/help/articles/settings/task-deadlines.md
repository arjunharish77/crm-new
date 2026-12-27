---
title: Set deadlines for tasks
summary: Decide how soon tasks of each priority must be started and finished.
for: Admins
order: 640
screens: /dashboard/settings/automation/service-levels
keywords: SLA, due time, overdue, task priority, urgent, response time, minutes
related: my-work/tasks, settings/task-playbooks, settings/report-limits, settings/service-desk
---
An urgent task should not wait as long as a small one. Here you say how soon a task of each priority must be started, and how soon it must be finished.

## Set the times

1. Open **Settings**, then **Sales automation**, then **Task deadlines**.
2. In the row **Urgent**, type the minutes in **Start within (minutes)**, for example 30.
3. Type the minutes in **Finish within (minutes)**, for example 240 for four hours.
4. Do the same for **High**, **Medium** and **Low**.
5. A bar appears at the bottom. Press **Save changes**.
   ![The task deadlines](settings-task-deadlines)

If a box is empty:

- an empty start box means the start isn't checked
- an empty finish box means the due date of the task itself is used

| Time | Minutes |
|---|---|
| 1 hour | 60 |
| 4 hours | 240 |
| 1 day | 1440 |
| 3 days | 4320 |

To stop the deadlines for one priority, turn off **On** in its row.

> Tip: start with **Urgent** only. When this works well, add the others.

## Common questions

### A task already has a due date. Which one counts?

If the finish box is empty, the due date of the task counts. If you filled in the finish box, the minutes for this priority count.

### Are these the deadlines for cases?

No. Cases have their own, under **Case deadlines** in the [service desk](settings/service-desk).

### Who can change the deadlines?

Only admins.
