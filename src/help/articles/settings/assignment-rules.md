---
title: Decide who gets new leads
summary: Set rules that give each new lead to the right counsellor at once.
for: Admins
order: 600
screens: /dashboard/settings/automation/assignment-rules
keywords: lead distribution, round robin, auto assign, allocation, routing, lead owner, load balancing, territory
related: settings/assignment-problems, settings/sales-groups, settings/users, settings/lead-scoring
---
An assignment rule gives a new lead an owner without anybody doing it by hand. The rules are tried from the top, and the first one that fits is used.

Rules work for leads that come from forms, imports and other systems. When a person adds a lead by hand, that person is the owner.

![The list of assignment rules](settings-assignment-rules)

## Example: walk-ins go to a senior counsellor

You want this: walk-ins and referrals go to Demo Counsellor 1. All other leads go to the others in turn.

1. Open **Settings**, then **Sales automation**, then **Assignment rules**. Press **Add rule**.
2. On **Basics**, type the **Rule name** and choose the **Record type**.
3. Choose the tab **Who gets it**. Leave **Round robin** and tick Demo Counsellor 1.
   ![Who gets the leads of this rule](settings-assignment-who)
4. In **Fallback user**, choose who gets the lead when nobody above can take it.
5. Choose the tab **Conditions**. Add: the source is Walk-in or Referral.
6. Choose **Try it**, pick a lead, and press **Run**. You see who would get it.
7. Press **Save rule**.
8. Make a second rule without conditions for the other counsellors. On **Basics**, turn on **Default rule**. It always stays last.

## Ways to share out

| Assignment strategy | Who gets the lead |
|---|---|
| **Round robin** | The next person in turn |
| **Load based** | The person with the fewest open ones. Closed ones don't count |
| **Weighted round robin** | In turn, but some people get a bigger share |
| **Skill based** | In turn, among people with the right skills |
| **Account/owner affinity** | The person who already owns a lead with the same email |
| **Territory based** | The sales group for this place |

People who are outside their working hours or at a limit in [Agent capacity](settings/agent-capacity) are passed over while someone else is free.

## Common questions

### In which order are the rules used?

From top to bottom. Drag a rule to move it. Put special rules above general ones: a rule without conditions takes everything, so the rules below it are never used.

### Do the rules change old leads?

No. They work only for new ones. To move old leads, use [bulk actions](sales/bulk-actions).

### I brought back a deleted default rule, and it is paused

There can be only one default rule. When you have another one by now, the old one comes back paused. Turn on **Default rule** on the one you want; the other stops being the default.

### Can I test all the rules together?

Yes. Press **Simulate** at the top. Nothing is assigned. Old tests are in **Simulation history**.

### A lead went to the wrong person. What do I check?

Read [when a lead goes to nobody, or to the wrong person](settings/assignment-problems).
