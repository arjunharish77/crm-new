---
title: Stop duplicate leads
summary: Set a rule that blocks or warns when the same person is added twice.
for: Admins
order: 360
screens: /dashboard/settings/data/duplicates
keywords: duplicate, same phone, same email, twice, double lead, block, warn, dedupe, duplicate rule
related: settings/merge-duplicates, sales/duplicate-leads, sales/import-leads
---
A student fills in your form on Monday and calls on Tuesday. Without a rule, you can get two leads, and two counsellors call the same person. A duplicate rule stops this when the second lead is saved.

## Add a rule

1. Open **Settings**, then **Data model**, then **Duplicates**.
2. On the **Rules** tab, press **Add rule**.
3. Type a **Rule name**, and choose **Lead** in **Module**.
4. In **When a duplicate matches**, choose what happens.
5. Under **Matching fields (choose up to five)**, tick **Phone**.
6. Press **Save rule**.
   ![The window for a duplicate rule](settings-duplicate-rule)

| Choice | What happens |
|---|---|
| **Block saving** | The second lead can't be saved |
| **Warn and allow saving** | The person sees a warning and decides |

## How a rule compares

All ticked fields must be the same. With **Phone** and **Email** in one rule, both must match. To find people with the same phone or the same email, make two rules.

Capital letters and spaces around a text make no difference. In phone numbers, signs such as dashes make no difference. An empty field never matches.

> Tip: start with one rule for the phone and one for the email.

## Common questions

### Does the rule clean up old duplicates?

No. It works when a record is added, or when one of its matching fields is changed. To clean up, [merge them](settings/merge-duplicates).

### Brothers share one phone number. Is that a problem?

Yes, if the rule blocks. Choose **Warn and allow saving**, or tick **Name** as well.

### Can I use my own fields in a rule?

No. You can choose only from the fields in the window.

### Who can make rules?

Only admins.
