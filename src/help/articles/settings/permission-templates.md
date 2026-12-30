---
title: Hide a field or block an action
summary: Use permission templates to hide phone numbers, or to stop exports or deletes.
for: Admins
order: 130
screens: /dashboard/settings/access/roles
keywords: hide phone number, hidden field, read-only field, field permission, block export, stop delete, mask, template
related: settings/roles, settings/access-check, settings/export-rules, settings/sales-groups
---
A role is broad: "can edit leads". A permission template is finer: "can edit leads, but can't see the phone number, and can't export". You make a template once and give it to a role, a sales group or one person.

## Example: hide the phone number

Your callers should call from the CRM, but not write numbers down.

1. Open **Settings**, then **Users & access**, then **Roles & permissions**. Choose the **Permission templates** tab.
2. Press **Create template** and type a name.
3. In **Module or type**, choose **Lead**.
4. Find **Phone** in the list and press **Hidden**.
5. Press **Save template**.
   ![The window for a permission template](settings-template-window)
6. Go to **Roles**, edit the caller's role, choose the template in **Permission template**, and save.

The callers can still call. The number is not in lists, search, history, exports or reports. In notes it is replaced by "[number hidden]". This also counts for opportunities: they show the student's name, phone and email, and follow what you choose here for **Lead**.

For [your own fields of applications](sales/application-fields), choose **Application** in **Module or type**.

## Block an action

Under **Actions allowed** you find **View**, **Create**, **Edit**, **Delete**, **Import** and **Export**.

> Important: while all switches are off and were never saved, the template doesn't limit actions. As soon as you turn one on, only the ones that are on are allowed. To block only exports, turn on all the others.

An action must be allowed twice: by the role and by the template. A template can't give more than the role gives.

## When a person has more than one template

The CRM uses them in this order: sales group, then role, then the person's own **Permission template override**. If two of them disagree, the later one wins.

## Common questions

### Do templates count for admins?

Fields yes: a hidden field is hidden from an admin who has the template. Actions no: an admin can always do them.

### Why does my change wait for approval?

Your workspace asks for a second admin. Read [admin approvals](settings/admin-approvals).

### Who changed a template?

Look in the [audit log](settings/audit-log). It shows who added, changed or deleted a template, and what was different before.

### What happens when I delete a template?

You can only delete a template that nobody has. If people, roles or sales groups still have it, the window names them. Give them another template first, or none. This way, a phone number that the template hides doesn't suddenly show.

### Can somebody without access to leads see phone numbers?

Yes, on the opportunities they may open. An opportunity has the student's name, phone and email itself, so the person can call, email and use WhatsApp, and reads the whole WhatsApp chat with that student. To hide these, hide **Name**, **Phone** and **Email** for **Lead** in a template and give it to them.

### What does "Read only" do?

People see the field but can't change it.

### I turned off Export for leads. What else stops?

Files with the same people in them, such as call logs and case lists, are blocked too.
