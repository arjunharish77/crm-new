---
title: Build an automation
summary: Choose what starts it, add steps, test it, and publish it.
for: Managers and admins; publishing is for admins
order: 50
screens: /dashboard/automations-v2/[id]
keywords: workflow builder, trigger, if else, wait, send email, create task, webhook, test, publish, enroll, exit conditions, split test
related: marketing/automations, marketing/automation-history, messages/whatsapp-templates
module: Automations
---
Example: when a new lead comes in, make a task to call them, wait a day, and then send an email.

1. Open **Automations** and press **New automation**.
2. Type a name at the top. The automation saves itself as a draft from then on.
3. Under **Designer**, choose the **Trigger**.
   ![The builder](marketing-automation-builder)
4. Press the **+** below the trigger.
5. Choose a step. You can search for it.
   ![The steps you can add](marketing-automation-steps)
6. Fill in the step and press **Save step**.
7. Add more steps in the same way.
8. Press **Test**, choose a student and press **Run test**. A test changes nothing.
9. Press **Publish**, and then turn on the switch.

Only workspace admins can publish and switch on. If you aren't one, ask an admin when your draft is ready.

## Useful steps

| Step | What it does |
|---|---|
| **If/else** | Goes one way or the other, for example by course |
| **Wait** | Waits before the next step |
| **Wait until activity** | Waits until something happens |
| **Create task** | Gives a person something to do |
| **Send Email / Notify** | Sends an email, an SMS or a WhatsApp message |
| **Send WhatsApp template** | Sends an approved template from your own number |

## Stop it from running too often

Under **Safety guards**, **Max runs per record** says how often it may run for one student. With **Exit conditions** you say when it must not run, for example when the student has already enrolled.

## Common questions

### Does it also run for students who are already in the CRM?

Not by itself. Press **Enroll** and choose the students.

### I changed it. Do people get the new version?

Only after you press **Publish**. Until then the older version keeps running.

### Can I go back?

Yes. Press **Versions** and choose **Restore as draft**. Then publish it.

### Do messages go to students who opted out?

No. The [do-not-contact switches](messages/do-not-contact) also hold here.
