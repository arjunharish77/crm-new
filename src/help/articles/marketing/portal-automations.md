---
title: Automations for applications and portals
summary: Start an automation when an application changes, a form isn't finished, a fee is late or a document is checked.
for: Managers and admins; publishing is for admins
order: 55
screens: /dashboard/automations-v2/[id]
keywords: application trigger, portal trigger, document rejected, application stage, application changed, update application, fee paid, fee late, form not finished, abandoned form
related: marketing/build-automation, sales/application-page, service/portal-messages, marketing/automation-history
module: Automations
---
You build these like [every other automation](marketing/build-automation). Only the trigger is different.

## Start it from an application

If you use applications, you can choose these triggers: **New application**, **Application changed**, **Application stage changed**, **Application document uploaded** and **Application document reviewed**.

- For **Application changed**, choose under **Starts on** if any change counts, or only a change of certain fields, such as the owner or [one of your own](sales/application-fields).
- An email with an empty **To** goes to the lead of the application.
- Conditions can look at the application, such as its stage, its program, the document, or how many required documents still need to be verified.
- The step **Update application** fills in fields. If the program doesn't have a field, that field is left out.
- The step **Change application stage** moves the application to the stage with that name in its own program. So one automation can work for all programs. The rules of the stage still count: if a document is missing, the application stays where it is, and [the history](marketing/automation-history) says why.

Example: when a document is reviewed, and no required documents are left to verify, move the application to **Submitted**.

## Start it from a portal

With a [portal](service/portals), you can start one when somebody does something there:

| Subject | Triggers |
|---|---|
| The form | **Portal form started**, **Portal form sent in**, **Portal form not finished**, **Portal form withdrawn**, **Portal form opened again** |
| Money | **Portal fee to pay**, **Portal fee paid**, **Portal fee late**, **Portal fee refunded**, **Portal payment failed** |
| Papers and questions | **Portal document uploaded**, **Portal document accepted**, **Portal document refused**, **Portal question asked** |

![Triggers for applications and portals](marketing-automation-triggers)

It runs for the person's lead, within about a minute. You can limit it to one portal, form, fee or program. For **Portal form not finished**, say under **Nobody touched it for** how long to wait. It starts once for each form. Test submissions never start it.

> Tip: the portal sends its own messages too. Look at [the news people get](service/portal-messages) first, so that nobody gets the same news twice.

## Common questions

### Does it run for forms that were started earlier?

No. It counts what happens after you switch it on. There is no **Enroll** for these triggers, but **Test** works.

### Can I write the stage or the fee in a message?

Yes, in an email or an SMS. Open **Details you can fill in** and choose it.

In the step **Send WhatsApp template**, a blank can take the details of the portal: the fee, the amount still to pay, the due date, the document or the link to the person's page. You find them under **Portal** when you choose what fills the blank. Only details that the trigger has are there. If the template has a button with a link, choose **End of the link (for a button)** for it. The stage of an application can't go into a WhatsApp blank.

### It says that I can't change an application field

A step changes a field that is hidden from you or that you can only read. Take the field out of the step, or ask an admin who can change it to publish the automation.
