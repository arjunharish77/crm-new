---
title: Build and publish a form
summary: Add fields, choose where the answers go, and make the form public.
for: Admins
order: 20
screens: /dashboard/forms/[formId]
keywords: form builder, add field, required, dropdown, thank you message, redirect, conditional logic, spam, captcha, publish, versions, crm placement
related: marketing/forms, marketing/form-submissions, settings/duplicates, settings/fields
module: Forms
---
Build a form for your website, or one that your team fills in inside the CRM. Only workspace admins can do this.

1. Open **Forms** and press **New form**.
2. Type a name, such as "Open day registration", and press **Create and edit**.
3. Under **Fields**, press a field to add it. Your form is in the middle, under **Canvas**.
   ![The form builder](marketing-form-builder)
4. Press a field on the canvas. Under **Properties** › **Field** you can change its label, make it required and choose its options.
5. In **Data mapping**, choose the **Module field** that the answer goes to, such as the lead's phone.
6. Press **Publish** and check what changes. Then press **Publish** again.

If a question sets when a task or an activity is due, the answer is read in your workspace's time. An answer with only a day is due at the end of that day.

Your changes save as a draft while you work. People see them only after you publish.

## Settings of the form

Under **Properties**, open **Settings**. There you find:

- **Submit button text** and **Success message**.
- **Redirect URL**: the page a student goes to afterwards.
- **When the person is already a lead**: create a new lead, update the old one, or keep it as it is. **Update** follows your [capture rules](connect/capture-rules): they say for each field whether an old value may change.
- **Accepting responses**: turn the form on or off.

## Use the form inside the CRM

Open **CRM placement**, turn on the places where the form should show, and press **Save placement**. You can also choose who sees it.

![Where the form shows in the CRM](marketing-form-placement)

## Common questions

### I changed the form, but the website shows the old one

Press **Publish**. Until then your changes are only a draft.

### Can I go back to an older form?

Yes. Press **Versions**, choose one and press **Restore as draft**. Then publish it.

### How do I show a question only to some students?

Choose the field and use **Conditional logic** under **Properties**. For example, ask for the entrance score only when the course is MBA.

### How does the CRM know that someone is already a lead?

It uses your [duplicate rules](settings/duplicates). Without any, the same email or phone means the same person.
