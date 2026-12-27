---
title: A new lead went to nobody, or to the wrong person
summary: What to check when an assignment rule doesn't do what you expect.
for: Admins
order: 605
screens: /dashboard/settings/automation/assignment-rules
keywords: unassigned lead, no owner, wrong owner, rule not working, too many leads, limit, on leave, skills, archived rule
related: settings/assignment-rules, settings/users, settings/teams, settings/agent-capacity
---
Your rules are ready, but a lead has no owner, or a person on leave still gets leads. This page helps you find the reason.

## Check it in this order

1. Open **Settings**, then **Sales automation**, then **Assignment rules**. Press **Simulate** and choose the lead.
2. Read which rule was used, and why each person was taken or skipped.
3. Correct the setting from the table, and simulate again.

| What you see | Why, and what to do |
|---|---|
| No rule fits | Add a **Default rule** at the end |
| A rule fits, but nobody can take the lead | Choose a **Fallback user** in the rule |
| The person is skipped | Turn on **Available for lead/opportunity assignment** in [Users](settings/users) |
| Skipped in the evening | The person's [team](settings/teams) has working hours. For someone with no main team, the teams they were added to count |
| Skipped, with **(Agent capacity)** after the reason | The person is outside their working hours, or has reached a limit, in [Agent capacity](settings/agent-capacity) |
| Skipped because of a skill | Add the skill to the person in Users |
| A higher rule took the lead | Drag your rule above it |

If a rule fits but nobody can take the lead and there is no fallback, the CRM tries the next rule.

## When somebody is on leave

Edit the person in Users and turn off **Available for lead/opportunity assignment**. All rules skip them. Turn it on again when they are back.

## Limits for each person

On the tab **Limits** you can set **Max open records per user** and **Max new assignments per period**.

> Important: these limits are not a hard stop. When everybody in the rule has reached the limit, the CRM still gives the lead to one of them. So a lead is not left alone.

The hours and limits in [Agent capacity](settings/agent-capacity) work the same way: people who are free come first, and when nobody is free the lead is still given to one of them.

## Common questions

### Does the limit look only at open leads?

Yes. Leads in a closed status, such as Converted or Lost, don't count. Merged and deleted leads don't count either. For opportunities, a closed stage doesn't count. **Load based** uses the same count.

### I archived a rule by mistake. Can I get it back?

Yes, for 30 days. Open **Archived rules** below the list.

### Who gets a lead that a counsellor adds by hand?

The counsellor. Rules are not used for these leads.
