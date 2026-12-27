---
title: Choose how application numbers look
summary: Set the letters, year and length of the number that every new application gets.
for: People who manage applications
order: 160
screens: /dashboard/applications/numbering
keywords: application number, format, prefix, suffix, numbering rules, financial year, sequence
related: sales/applications, settings/catalog
module: Product catalog
---
Every application gets a number by itself, such as `APP-2026-000015`. You can change how new numbers look. For example, one university may want `MBA-2026-0001`.

You need the manage permission for applications.

1. Open **Applications** and press **Numbering rules**.
   ![Application numbering, with the rule editor](sales-application-numbering)
2. To make a rule for one university, opportunity type or intake only, choose it. Leave all three on **None / any** to change the number for everybody.
3. Type a **Prefix**, the part in front. Type a **Suffix** if you want something behind the number.
4. Set how many digits the number has at least.
5. Read the example, then press **Save rule**.

## Put the year in the number

| Type this | You get |
|---|---|
| `{YYYY}` | The year, such as 2026 |
| `{FY}` | The financial year, such as 2026-27 |

Choose the time zone and the month your financial year starts, so the year changes on the right day.

## Common questions

### Do old applications get a new number?

No. Only new applications follow the rule.

### Does counting start again every year?

No. The workspace has one count, and it only goes up.

### Two rules fit the same application. Which one counts?

The more exact one. A rule for one university and one intake wins over a rule for the university alone.
