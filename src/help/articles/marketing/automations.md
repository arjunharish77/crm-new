---
title: What automations do
summary: Let the CRM do routine work by itself, and switch an automation on or off.
for: Managers and admins
order: 40
screens: /dashboard/automations-v2
keywords: workflow, automatic, trigger, rules, auto email, auto task, auto assign, turn off automation
related: marketing/build-automation, marketing/automation-history, marketing/journeys, settings/roles
module: Automations
---
An automation does something by itself when something happens. For example, when a walk-in student is added, it makes a task to call them within the hour.

Every automation has two parts:

- A **trigger**: what starts it, such as **New lead** or **Call missed**.
- **Steps**: what it then does, such as sending an email or making a task.

Open **Automations** in the menu to see them all.

![The list of automations](marketing-automations)

- **On**: it runs.
- **Off**: it doesn't run.
- **Draft**: it was never published.
- **Unpublished changes**: someone changed it, but the older version still runs.
- **Written with AI** or **AI draft waiting**: an AI app wrote what isn't published yet. Read every step before you publish.
- **Doesn't start yet: publish it again**: see the question below.
- **Runs** shows how often it has run.

## Switch one on or off

1. Open the menu at the end of its row.
2. Choose to turn it on or off.

Everyone with access to automations can switch one off. Only workspace admins can switch one on.

## What people use them for

- Make a task when a call is missed.
- Send a welcome email after a new enquiry.
- Send a WhatsApp template when a student moves to a new stage.
- Give a lead to another person when a task is overdue.
- Tell a student which document was rejected, and why.
- Make a call task when somebody started a form on your [portal](service/portals) and didn't finish it.

## Common questions

### I don't see Automations in my menu

Your [role](settings/roles) needs access to it.

### What does [Journey] before a name mean?

It holds the steps of a [journey](marketing/journeys). Change it from there.

### Why does it say "Doesn't start yet: publish it again"?

It starts from an activity or a task on an opportunity. Before, this trigger never started anything. It works now, but only after an admin publishes the automation again, so that no messages go out by surprise. Read its steps first, and then press **Publish**.

### Why does a step say "Waiting for an admin"?

More messages or calls were started by form entries without a code than your workspace allows in a day. An admin releases or drops them in [Held messages and calls](settings/held-contact).

### What happens when I archive one?

It stops. You can restore it for 30 days, and then it is deleted. Only the person who made it or an admin can archive it.
