---
title: Ask for approval before data is exported
summary: Choose the fields that need a yes from an admin before an export starts.
for: Admins
order: 250
screens: /dashboard/settings/security/export-rules
keywords: export approval, protect phone numbers, sensitive field, data leak, stop export, permission to export
related: settings/export-activity, my-work/approvals, sales/export-leads, settings/fields
---
An export rule says: "If this field is in the export, an admin must agree first." For example, add the lead's email, and every lead export waits until an admin approves it. A rule for a lead's name, phone or email also counts for files of opportunities, because these have them too.

## Add a rule

1. Open **Settings**, then **Security & compliance**, then **Export rules**. Press **Add field**.
2. In **Data**, choose for example **Leads**.
3. In **Field key**, type the key of the field, for example email or phone.
   ![The window for a field that needs approval](settings-export-rule)
4. Press **Add field**.

You find the key of your own fields in the **Key** column of [Objects & fields](settings/fields).

> Note: a lead export always holds every field. So one rule on leads is enough: every export of leads then needs approval. The same is true for opportunities. A rule for a lead's name, phone or email also counts for the PDF of a [portal submission](service/portal-pdf). A rule on reports or forms counts for all reports or all forms. The file of a report somebody built also waits when one of its columns has a rule, for example a list of opportunities with the student's phone number.

## Approve an export

A waiting export shows in **My work**, then [Approvals](my-work/approvals). Approve it, and the file is made. Reject it, and there is no file.

## Common questions

### Can I stop exports completely?

Yes, for some people. Turn off **Export** in a [permission template](settings/permission-templates).

### How do I remove a rule?

Press the bin in the row of the rule. New exports then start without approval.

### Does the rule change old files?

No. Files that people have already downloaded are outside the CRM. Look at the [export activity](settings/export-activity) to see who has them.

### Who can add a rule?

Only admins.
