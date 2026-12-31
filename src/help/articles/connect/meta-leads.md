---
title: Get leads from Facebook and Instagram ads
summary: Connect your Meta app once, then choose the page and the forms whose leads should come in.
for: Admins, with the person who runs your ads
order: 33
screens: /dashboard/settings/integrations/lead-sources
keywords: meta, facebook, instagram, lead ads, instant form, access token, app secret, page, business settings
related: connect/lead-sources, connect/lead-source-costs, connect/capture-rules
---
When a student fills in a form inside Facebook or Instagram, the answers reach the CRM within a minute or so. You need your own app at Meta. Somebody who manages your business account there can make it.

## Connect your Meta app

1. Open **Settings**, then **Lead sources**, and the tab **Connections**.
2. Press **Add connection** and choose Meta.
   ![Connecting a Meta app](connect-meta-connection)
3. Fill in the **App ID**, the **App secret** and the **Access token**. Under each box you read where to find it.
4. Press **Add connection**. The CRM checks the three at once and says what is missing.

> Important: these are like passwords. Type them only into this window, and never send them in a message.

## Choose the forms

1. Press **Add source** and choose Facebook and Instagram. Give it a name.
2. In **Setup**, under **Forms**, choose the connection and the page.
3. Choose the forms. Choose none to take every form of the page, new ones too.
4. Save, then open **Fields** and check where each question goes.

## Common questions

### It says new leads are fetched once an hour

Meta doesn't send the leads by itself yet, so the CRM asks for them. Press **Ask Meta again to send new leads** in the menu of the connection. When your app already sends its news to another system, the CRM leaves that as it is and goes on asking once an hour.

### A lead I had already didn't get the new phone number

That is meant to be so. Anybody can fill in the form of an ad, so it never changes the phone or email of a lead you have. You find what was typed in the **Lead capture** activity.

### Leads are missing

On the tab **Leads** of the source, press **Look for missed leads**. It looks back 7 days.

### The connection says Not working

The access token may have ended, or a right was taken away. Make a new token, press **Edit** and type it in. Leads that were waiting are then taken in.
