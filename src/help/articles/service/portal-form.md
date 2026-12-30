---
title: Build the form of a portal
summary: Add steps and questions, ask some only when they matter, and choose where each answer goes.
for: People who build portals
order: 120
screens: /dashboard/portals/[id]/design
keywords: application form, questions, steps, conditions, required, upload, documents, enquiry form, mapping, fields, declaration
related: service/portal-journey, service/build-portal-pages, service/portal-submissions, settings/fields, marketing/forms
module: Portals
---
A new portal has two forms. The **Enquiry** is short, and anybody can send it. The **Application or request** comes after signing in, is saved step by step, and can ask for files.

## Add a question

1. In the builder, press **Forms** at the top and choose a form.
2. Press **Add step** for a new part, such as "Education".
3. Press **Add question** and choose its kind, such as **Date**, **Choose one** or **File upload**.
4. On the right, write the **Question**, and a short help text if people need it.
   ![A question and its settings](portal-form)
5. Turn on **Has to be answered** if you can't go on without it.
6. Under **The answer goes to**, choose the place in the CRM, such as the lead's phone number or one of [your own fields](settings/fields) of the lead, the application or the opportunity.
7. Press **Preview** and fill it in once yourself.

If you choose no place, the answer is **Only kept with what was sent in**. You still see it there and in the export.

## Ask only when it matters

Under **When it is asked**, add a condition. For example, ask "Name of your employer" only when "Are you working?" **is** Yes. A question that isn't asked never blocks anybody.

A whole step can wait too, for example until a fee is paid. Press the title of the step and choose under **When it opens**. See [Show everything to do on one page](service/portal-journey).

## Ask for papers

- For admissions, the papers in the programme's checklist are asked for by themselves.
- To ask inside a step, add **File upload**. Under **Counts for this document**, choose the paper, so that nobody has to upload it twice.
- You choose the kinds of file and how many. People can add PDF, JPG and PNG files.

> Important: on the live address, uploads stay closed until virus checking is set up for your CRM. Ask your CRM provider.

## Common questions

### I changed the form. What about people who have already started?

They go on with the form they started with. The new one is for whoever starts after you publish.

### The enquiry form can't be published. Why?

It needs a question for the email or the phone number that goes to the lead. Without it you couldn't answer.

### When do answers reach the lead?

When the person sends the form in, not while they type. Details the lead already has, such as the email, are not replaced. When the person changes something later, only the answers they changed are written again.
