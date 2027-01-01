---
title: Import applications from a file
summary: Bring in the applications you kept in a spreadsheet, with their old numbers and dates, and undo it if needed.
for: Admins
order: 135
screens: /dashboard/applications
keywords: import applications, applications from excel, csv, spreadsheet, old applications, undo import, example file, columns
related: sales/applications, sales/import-leads, sales/application-fields, settings/catalog
module: Product catalog
---
Use this when your applications were kept in a spreadsheet until now. Each student must already be a lead in the CRM, so [import the leads](sales/import-leads) first.

## Import the file

1. On the **Applications** page, press **Import**.
2. Press **Example file** to see the columns. Save your own list as a CSV file with the same columns.
3. Press **Choose file**. Nothing is saved yet: the CRM checks every row and says what it would create.
   ![The Import applications window, with one row that has a problem](sales-application-import)
4. Rows with a problem come first. Correct them in your file and choose it again, or leave them out.
5. Press **Import**.

| Column | What to write |
|---|---|
| **phone**, **email** | One of them is enough to find the lead. Give both when two leads share a number |
| **program** | Needed. The name from [the catalog](settings/catalog) |
| **university** | Only needed when several universities have a program with this name |
| **stage** | Any stage of the program, also a won or closed one. Empty: the first open stage |
| **course**, **intake** | The names from the catalog |
| **owner** | The person's email. Empty: the owner of the lead, or you |
| **number** | The old application number. Empty: the CRM gives a new one |
| **created** | The date of the application, for example 2026-06-30 or 30/06/2026. Empty: today |
| The name of one of your own fields | Its value: yes or no, a date like 2026-06-30 or 30/06/2026, or several choices with commas between them |

A lead who already has an application for the same program and intake is left out, so the same file can't make them twice. Automations don't start for imported applications, and the owners get no notification. A stage's own rules about documents, eligibility and fields are not checked. Reports and [targets](rewards/targets) count an application on the date in **created**, or today if it is empty.

## Undo an import

Press **Import** again. The window lists the imports of the last 30 days. Press **Undo** beside the wrong one. Its applications are deleted for good, except those somebody has worked on since. The leads stay.

## Common questions

### A row says "No lead has this phone or email"

Import or add the student as a lead first, with the same phone number or email. Then choose the file again.

### Can I import into my own fields?

Yes. Give a column the name of the field. The window tells you which of your own fields it found in the file. Under **New options this import will add** it names values that a dropdown doesn't have yet, when the field [adds new values by itself](settings/fields).
