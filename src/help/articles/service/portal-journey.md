---
title: Show everything to do on one page
summary: Form, documents, payment and interview as cards, steps that wait, and sending in when the fee is paid.
for: People who build portals
order: 122
screens: /dashboard/portals/[id]/design
keywords: checklist, required papers, programme closed, refund task, everything to do, your application, cards, progress, wait for payment, step opens later, send in when paid, order of steps
related: service/portal-form, service/portal-fees, service/build-portal-pages, service/portal-results
module: Portals
---
In a new portal, each person has a page **Your application** or **Your request**. It shows all they have to do, in one place.

![The page with everything to do](portal-journey)

There is a card for the **Form**, the **Documents** and the **Payment**, and one for the **Interview** when they can book one. Each says **To do**, **Waiting** or **Done**. The box **Before you can send it in** lists what is still missing.

If your portal has no such page, open the builder and add the block **Everything to do** to a page for one application. See [Build the pages of a portal](service/build-portal-pages).

## Let a step wait

For example, the documents should only open after the application fee is paid.

1. In the builder, press **Forms** and choose the form that people fill in after signing in.
2. Press the title of the step.
3. On the right, under **When it opens**, tick the fees or the earlier steps it should wait for.
   ![When a step opens](portal-step-opens)

The list then says **waits** beside the step. The person sees the step, and what it waits for. A fee that isn't charged to somebody doesn't hold them up.

## Send in when paid

With a fee that is needed to send it in, a person who has filled in everything can press **Send in when paid**. The answers are then locked, and it is sent in by itself when the money arrives. Until then they can press **Change my answers**.

In the CRM, the submission says **Waits for a payment**.

## Common questions

### Do missing documents stop somebody from sending it in?

Those that a question of the form asks for always do. The required papers of the programme's checklist can come later, unless you want them first: open the portal's **Settings**, choose **In the CRM**, and switch on **Required papers must be there before sending in**. The person then sees which ones are missing.

When your team or a partner fills in the form and the person has to confirm it, the papers are needed only when the person sends it in.

### Somebody paid, but the programme has closed

It isn't sent in. The person sees why and keeps all answers. Your team gets a notification, and the lead's owner gets a task to give the money back or to move the person to another programme. See [Give money back](service/portal-refunds).

### I can't choose a fee under "When it opens"

Only fees that are due before sending in are there. Add one first: see [Set up fees and discounts](service/portal-fees).
