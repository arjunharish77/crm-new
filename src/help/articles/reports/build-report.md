---
title: Build your own report
summary: Choose the records, columns and filters, publish the report, and share it. Also reports made by an AI app.
for: People who may create reports
order: 200
screens: /dashboard/reports/new, /dashboard/reports/custom/[id]
keywords: custom report, new report, create report, saved report, report builder, columns, publish, version history, share report, ai report
related: reports/reports, reports/schedule-report, settings/data-catalog, connect/what-ai-can-do
---
When no ready-made report answers your question, build a list of your own. For example: all open leads for MBA, with city, source and owner. Your role needs the right to create reports.

## Build it

1. On the **Reports** page, press **New report**.
2. Type a **Report name**.
3. Under **Records**, choose what the rows are, such as leads.
   ![A new report](reports-new)
4. Under **From**, keep all records you can see, or choose one of your views.
5. Open **Columns** and press **Add column** for each thing you want to see.
6. Open **Filters and order** to leave rows out, and to choose what comes first.
7. Open **Rows** to look at the result.
8. Choose **Who can see it**: everyone in this workspace, or only you and the admins.
9. Press **Save draft**, look at the rows once more, and press **Publish**.

After the first **Save draft**, the CRM saves your changes to the draft while you work. Others keep seeing the published version until you publish again.

> Tip: You can press **Describe it instead**, write what you need in your own words (up to 2,000 characters), and press **Build it**. Check the columns and filters afterwards.

A report on opportunities can also show the student: add **Lead's name**, **Phone** and **Email** from the opportunity's own columns. Everybody who may open the opportunity sees them, unless the field is hidden from them.

For a report on students' applications, choose **Applications** under **Records**. Your own fields of applications are there too. You need access to applications. A report on leads or opportunities can't have columns of applications.

To list results of [targets](rewards/targets), choose **Results of targets** under **Records**. They can't be combined with other records.

## Change, copy or remove it

Your reports are in the **Saved reports** tab. The menu of a report has **Version history**, **Make a copy**, **Change owner**, **Mark as no longer used** and **Delete**. Only its owner and admins can change it. A deleted report can be brought back for 30 days, under **Archived reports**.

![Saved reports](reports-saved)

## Reports made by an AI app

If you connected Claude or ChatGPT, you can say "Save this in the CRM as Pipeline at risk". The report then stands in **Saved reports** and works like a ready-made one. It has figures, charts, filters and the records behind each number, and it counts again each time you open it.

- **Name and sharing** in its menu changes the name, the description and **Who can see it**. A new one is seen only by you and the admins.
- To change figures, charts or tables, ask your AI app.
- **Version history** brings an older version back.

## Common questions

### Why does the report stop at 1,000 rows?

The screen shows up to 1,000. The exported file has every row, up to the export limit.

### Why does a colleague see other rows than I do?

Each person sees only records and fields their role allows, also in a shared report.

### Why does the file of my report wait for approval?

A column in it is on your admin's list of [export rules](settings/export-rules), for example the phone number. The report on the screen isn't affected. If somebody adds such a column after you asked for the file, there is no file; export the report again.

### Why does it say that a report uses something my role can't see?

The report has a filter on a field that is hidden from you, so its rows would be wrong for you. The same can happen with a metric on a dashboard, a file or a scheduled report. You can't make a copy of such a report either. Ask an admin if you need the field.
