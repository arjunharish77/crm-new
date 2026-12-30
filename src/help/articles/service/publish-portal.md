---
title: Test a portal and publish it
summary: Put it on staging, let testers try it, publish it to live, and go back to an older version if you must.
for: People who build portals, and admins
order: 125
screens: /dashboard/portals/[id], /dashboard/portals/[id]/design
keywords: staging, live, go live, version, roll back, undo publish, tester, test, publish
related: service/build-portal-pages, service/portal-address, service/portal-submissions, settings/portal-payments
module: Portals
---
Each time you publish, the CRM keeps a numbered version. A version never changes, so you can always go back to it.

## Test it first

1. Connect a test address. See [Give a portal its web address](service/portal-address).
2. Open the tab **Testers** and press **Add tester**. Type the name, and an email or a phone number.
   ![The people who test](portal-testers)
3. In the builder, press **Put on staging**. Write a short **Note** about what is new.
4. Ask the testers to open the test address, sign in, fill in the form and upload a file.
5. Look at the result under **Submissions**, with the switch on **Test**.

Only testers get in on staging. Anybody else who opens the address sees the sign-in page and nothing of your design. Only testers get its messages, too. What they send makes no lead and no application. Payments there use the test account of your gateway.

## Publish it

Only a workspace admin can do this.

1. In the builder, press **Publish to live**.
2. Read what changes and what is still wrong. Red points must be put right first, for example a privacy page that still has the sample text.
   ![What changes on the live portal](portal-publish)
3. Write a **Note** and publish.

You can also publish exactly the version you tested: open the tab **Versions** and choose **Publish it to live** in its menu.

## Go back to an older version

1. Open **Versions**.
   ![The versions of a portal](portal-versions)
2. Press **Look at it** or **What is different from live** to find the right one.
3. An admin opens its menu and chooses **Go back to it on live**.

Visitors get the older version at once. What people sent in stays. To work on an older version, choose **Put it into the draft**.

## Common questions

### Do settings and fees need publishing too?

No. A change under **Settings** or **Payments** counts as soon as you save it, on staging and on live. Only pages, forms and translations have versions.

### Who published this?

**What happened** on the tab **Versions** shows who did what and when.

### Can an AI app publish to live?

No. A person does that.
