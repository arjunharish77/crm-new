---
title: Your own fields on applications
summary: Keep details such as an interview score on each application, ask for them at a stage, and use them everywhere.
for: Admins, and everyone whose role includes applications
order: 145
screens: /dashboard/settings/data/fields, /dashboard/settings/data/catalog, /dashboard/applications/[id]
keywords: application custom field, interview score, field per program, required field, stage needs field, extra field application
related: settings/fields, sales/application-page, sales/applications, settings/catalog
module: Product catalog
---
A lead has your own fields, and so does an application. For example, "Interview score" for each application, and "Scholarship note" only for the MBA.

## Add a field for all programs

1. Open **Settings**, then **Data model**, then **Objects & fields**.
2. Choose the tab **Applications**.
   ![Fields of applications](settings-application-fields)
3. Press **Add field** and go on as with [every other field](settings/fields).

## Add a field for one program

1. Open **Settings**, then **Data model**, then **Product catalog**.
2. Press the university, then the program.
3. Open the tab **Fields** and add it there.

In **Objects & fields** you see it too, with "Only for" and the name of the program.

## Ask for a field at a stage

1. In the program, open the tab **Stages** and edit the stage.
2. Under **Fields that must be filled in before entry**, tick the fields.
   ![A stage that needs two fields](settings-catalog-stage)
3. Save it.

An application can't be moved into this stage while one of these fields is empty. The window where you change the stage asks for them, so people can fill them in right there.

![A field that the next stage asks for](sales-application-stage-fields)

## Where you can use them

- On [the application page](sales/application-page), under **Details**.
- In the [list of applications](sales/applications): as columns, under **Filters**, in the file and in imports.
- In [reports](reports/build-report), [metrics](reports/metrics) and [targets](settings/targets).
- In [automations](marketing/portal-automations): start one when a field changes, or fill one in.
- In a portal, where [an answer of the form](service/portal-form) can fill it, and where [the person can read it](service/portal-what-people-see).

## Common questions

### The field is required, but it's empty on some applications

**Required on forms** counts in the windows of the CRM. An import, a portal or a connected system can leave it empty. To be sure, ask for it at a stage.

### Can I hide a field from some people?

Yes. In a [permission template](settings/permission-templates), choose **Application** in **Module or type**.

### I don't see the tab Applications

Your workspace needs the **Product catalog** module.
