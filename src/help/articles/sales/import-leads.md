---
title: Import leads from a file
summary: Bring many leads into the CRM from Excel or Google Sheets, in five steps.
for: Admins
order: 90
screens: /dashboard/imports/new
keywords: import, csv, excel, google sheets, upload, bulk add, mapping, import history, opportunities import
related: sales/add-lead, sales/duplicate-leads, settings/assignment-rules
---
You come back from an education fair with 200 names in a sheet. Import the sheet instead of typing them. Nothing changes in the CRM until the last step.

## Before you start

- Put the column names in the first row, and one person in each row below it.
- Save the sheet as **CSV** in Excel or Google Sheets. A file can be up to 25 MB.

## Bring the file in

1. Open **Leads** and press **Import**.
   ![Choose the file](sales-import)
2. **Upload CSV**: press **Choose file**, or drop the file in the box. Press **Continue**. To see how a file should look, press **Download a sample lead CSV**.
3. **Map columns**: check that each column goes to the right field. Choose “Don’t import” for a column you don't need.
   ![Each column of your file goes to a field](sales-import-map)
4. **Duplicates**: choose what happens when the email is already in the CRM. Capitals and spaces around the email make no difference.
5. **Preview**: read how many leads will be created, updated and skipped, and which rows have errors.
6. **Import**: start it. It runs by itself, so you can leave the page.

At the end you see how many were created, updated, skipped and failed. Press **Download row report** to see the reason for each row.

## The choices for duplicates

- **Skip duplicates (recommended)**: people who are there already stay as they are.
- **Update the existing record**: the file changes them. An admin must approve this first.
- **Always add as new**: every row becomes a new lead.

Your workspace's own [duplicate rules](settings/duplicates) also apply. The preview can't check those.

> Tip: import a small file with three rows first. If those three look right, import the rest.

## Common questions

### Who gets the new leads?

They follow your [assignment rules](settings/assignment-rules).

### My phone numbers have no country code

The CRM then uses your workspace's own country.

### I import the same kind of file every month

On the **Map columns** step, type a name under **Save this mapping for next time** and press **Save**. Next month, choose it under **Load a saved mapping**.

### Can I import opportunities too?

Yes. Press **Import** on the **Opportunities** page. The steps are the same.
