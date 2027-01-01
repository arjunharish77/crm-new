---
title: Import leads from a file
summary: Bring many leads into the CRM from Excel or Google Sheets, in five steps.
for: Admins
order: 90
screens: /dashboard/imports/new
keywords: ai import, clean a list, check rows, undo import, wrong file, import, csv, excel, google sheets, upload, bulk add, mapping, import history, opportunities import
related: connect/agency-leads, sales/add-lead, sales/duplicate-leads, settings/assignment-rules
---
You come back from an education fair with 200 names in a sheet. Import the sheet instead of typing them. Nothing changes in the CRM until the last step.

> Tip: a file from an agency you work with? Choose the agency under **From an agency** at the top right. Its columns are matched as last time, and its leads are counted for the agency. See [leads from an agency](connect/agency-leads).

## Before you start

- Put the column names in the first row, and one person in each row below it.
- Save the sheet as **CSV** in Excel or Google Sheets. A file can be up to 25 MB, and one import takes up to 9 MB of the columns you choose. Split a bigger file.

## Bring the file in

1. Open **Leads** and press **Import**.
   ![Choose the file](sales-import)
2. **Upload CSV**: press **Choose file**, or drop the file in the box. Press **Continue**. To see how a file should look, press **Download a sample lead CSV**.
3. **Map columns**: check that each column goes to the right field. Choose “Don’t import” for a column you don't need.
   ![Each column of your file goes to a field](sales-import-map)
4. **Duplicates**: choose what happens when the email is already in the CRM. Capitals and spaces around the email make no difference.
5. **Preview**: read how many leads will be created, updated and skipped, and which rows have errors. Dates in your file? Look at **How dates will be read**. **Warnings** names rows that come in with a change. **New options this import will add** names values that a dropdown doesn't have yet, when the field [adds new values by itself](settings/fields#let-a-dropdown-grow-by-itself).
6. **Import**: start it. It runs by itself, so you can leave the page.

At the end you see how many were created, updated, skipped and failed. Press **Download row report** to see the reason for each row.

## The choices for duplicates

- **Skip duplicates (recommended)**: people who are there already stay as they are.
- **Update the existing record**: the file changes them. An admin must approve this first.
- **Always add as new**: every row becomes a new lead.

Your workspace's own [duplicate rules](settings/duplicates) also apply. The preview can't check those.

## Dates in your file

The CRM reads a date the way it shows it: the day first. `05/01/2027` is 5 January 2027. These work too: `2027-01-05`, `5 Jan 2027`, `5 January 2027` and `5-Jan-27`, as Excel writes it.

On the **Preview** step, **How dates will be read** shows a few dates of each column as the CRM understands them, for example `05/01/2004 → 5 Jan 2004`. A date it can't read is never guessed: the row is marked, and the reason says how to write it.

> Tip: import a small file with three rows first. If those three look right, import the rest.

## Let an AI app prepare the list

Your list is untidy, with names and numbers in one column? If you [connected an AI app](connect/connect-claude) with **Read and change**, give it the list and say: "Clean this and prepare the import." It asks you which column goes where, and says which rows it isn't sure about.

Nothing is in the CRM yet. An admin starts it:

1. Open **Settings**, then **Integrations**, then **Imports**. The list says which AI app prepared it.
2. Press **Check rows**. Compare a few rows with your own list. The column **Result** says which rows need a look, for example because the phone number is in the CRM already.
3. Press **Start import**, or close the window and press **Reject**.

> Important: starting it also runs your assignment rules and automations for these leads, and they can send messages.

An AI app only adds new leads. People who are in the CRM already are skipped. It can't set who doesn't want to be contacted, so do that on the leads. It takes 200 rows at a time, and a list that nobody starts within 14 days is closed.

## Undo an import

You brought in the wrong file, or the columns went to the wrong fields. You can take back what the import created.

1. Press **Undo** at the end of the import. For an older one, open **Settings**, then **Integrations**, then **Imports**, and press **Undo** next to it.
2. Read how many leads go, and how many stay.
3. Press the **Delete** button in the window. A big import takes a little longer, so keep the window open.

The leads go to the [recycle bin](settings/recycle-bin), where you can bring them back for 30 days.

- A lead that somebody has worked on since stays, for example with a call, a note or a new status. A lead with an opportunity stays too.
- A lead that was already in the CRM stays, with the new details from the file. Undo doesn't bring the old details back.

## Common questions

### Who gets the new leads?

They follow your [assignment rules](settings/assignment-rules).

### What does a warning about an email or a name mean?

The row is still imported. An email that isn't a valid address is left out, and a name of more than 200 characters is shortened. Correct the file first if you need them. The row report lists these rows too.

### The report says that assignment or automations may not have finished

The import was interrupted just after this lead was saved, and then went on by itself. The lead is there once. Check that it has an owner.

### My phone numbers have no country code

The CRM then uses your workspace's own country.

### I import the same kind of file every month

On the **Map columns** step, type a name under **Save this mapping for next time** and press **Save**. Next month, choose it under **Load a saved mapping**.

### Can I import opportunities too?

Yes. Press **Import** on the **Opportunities** page. The steps are the same.
