---
title: Build an automation
summary: Choose what starts it, add steps, test it, and publish it.
for: Managers and admins; publishing is for admins
order: 50
screens: /dashboard/automations-v2/[id]
keywords: ai draft, write an automation, application trigger, document rejected, application stage, up-to-date details, workflow builder, trigger, if else, wait, send email, create task, webhook, test, publish, enroll, exit conditions, split test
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
8. Press **Test**, choose a student and press **Run test**. You see the steps it would take for them. Nothing is changed or sent.
9. Press **Publish**, and then turn on the switch.

Only workspace admins can publish and switch on. If you aren't one, ask an admin when your draft is ready.

## Let an AI app write the draft

If you [connected an AI app](connect/connect-claude) with **Read and change**, you can say what you want in your own words. For example: "When a new lead comes in, make a call task for the owner and wait a day."

- It makes a draft only, and the builder says that an AI app wrote it. Read every step, press **Test**, and then publish it as above.
- It can also explain an automation that you already have.
- It can only use approved templates for messages, and it can't add a step that sends data to another system.

## Useful steps

| Step | What it does |
|---|---|
| **If/else** | Goes one way or the other, for example by course |
| **Wait** | Waits before the next step |
| **Wait until activity** | Waits until something happens |
| **Create task** | Gives a person something to do |
| **Send Email / Notify** | Sends an email, an SMS or a WhatsApp message |
| **Send WhatsApp template** | Sends an approved template from your own number |

An If/else has a **Yes** and a **No** path. If you delete one of them, students who would take that path stop there. They don't go down the other one.

A date and time that you type in a step, such as **Due at**, **Reminder at** or **Resume at**, is in your workspace's time zone. You find it in [the workspace profile](settings/workspace-profile). A **Wait** can use another one: type it under **Timezone**.

In a message, open **Details you can fill in** to see what you can write between double curly brackets, such as the name of the lead.

## Start it from an application

If you use applications, you can also choose these triggers: **New application**, **Application stage changed**, **Application document uploaded** and **Application document reviewed**.

- An email with an empty **To** goes to the lead of the application.
- Conditions can look at the application, such as its stage, its program, the document, or how many required documents still need to be verified.
- The step **Change application stage** moves the application to the stage with that name in its own program. So one automation can work for all programs. The rules of the stage still count: if a document is missing, the application stays where it is, and [the history](marketing/automation-history) says why.

Example: when a document is reviewed, and no required documents are left to verify, move the application to **Submitted**.

## Use up-to-date details

New automations always read the lead and the opportunity as they are at that moment, with your own fields. An email with an empty **To** goes to the lead.

An automation from before December 2026 shows the switch **Use up-to-date details**. While it is off, that automation works as it always did: conditions on your own fields, or on the lead of an opportunity, may never fit, and after a wait it still sees the old values. Before you turn it on, read all its steps, because messages that weren't sent until now may start going out. Then press **Publish**.

## Stop it from running too often

Under **Safety guards**, **Max runs per record** says how often it may run for one student. With **Exit conditions** you say when it must not run, for example when the student has already enrolled.

## Common questions

### Does it also run for students who are already in the CRM?

Not by itself. Press **Enroll** and choose the students. An automation that starts from an application has no **Enroll**.

### I changed it. Do people get the new version?

Only after you press **Publish**. Until then the older version keeps running.

### It says somebody changed this draft

A colleague or an AI app saved a newer draft while you had it open. Copy what you typed and want to keep, and press **Reload**. This way nobody publishes something they haven't seen.

### Can I go back?

Yes. Press **Versions** and choose **Restore as draft**. Then publish it.

### Do messages go to students who opted out?

No. The [do-not-contact switches](messages/do-not-contact) also hold here.
