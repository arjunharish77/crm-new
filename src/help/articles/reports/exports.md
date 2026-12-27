---
title: Find and download your exports
summary: Where your export files wait, what each status means, how long they stay, and how to share one.
for: Everyone who may export
order: 240
screens: /dashboard/exports
keywords: export, download, csv, excel, file, queued, expired, share link, waiting for approval
related: sales/export-leads, settings/export-rules, settings/export-activity, reports/read-report
---
When you export leads, tasks or a report, the CRM makes the file in the background. You find it under **Exports** in the menu.

![Your exports](reports-exports)

1. Start an export from a list or a report. See [Export leads](sales/export-leads).
2. Open **Exports**.
3. When the status is **Ready**, press **Download**.

## What the status means

| Status | What it means |
|---|---|
| **Waiting for approval** | An admin has to allow it first |
| **Queued** | It is waiting for its turn |
| **Running** | The file is being made |
| **Ready** | You can download it |
| **Failed** | Something went wrong. Start it again |
| **Rejected** | An admin said no |
| **Expired** | It is too old. Start it again |

Files can be downloaded for 7 days. One file has at most 25,000 rows, so split a longer list with filters.

## Share a file

Press **Share link** to copy a link.

> Important: Anyone with this link can download the file without signing in. Send it only to people who may see the data.

## For admins

You see an **Approve** and a **Reject** button for exports that wait. **Export users** makes a list of your workspace's people.

## Common questions

### Why does my export need approval?

It has a field your admin marked as sensitive, such as a phone number. See [Export rules](settings/export-rules).

### Can others see my files?

Admins see who exported what, in [Export activity](settings/export-activity).
