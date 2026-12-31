---
title: Get leads from Google Ads forms
summary: Copy an address and a key into your Google lead form, and its leads come into the CRM.
for: Admins, with the person who runs your ads
order: 34
screens: /dashboard/settings/integrations/lead-sources/[id]
keywords: google ads, lead form, webhook, key, test data, search ads
related: connect/lead-sources, connect/lead-source-costs, connect/capture-rules
---
A lead form in Google Ads can send each answer straight to the CRM. You copy two things, and no developer is needed.

## Connect a form

1. Open **Settings**, then **Lead sources**. Press **Add source**, choose Google Ads and give it a name.
2. In **Setup**, press **Make a key**. Copy the key now, because it is shown only once.
   ![The address and the key for Google](connect-google-setup)
3. In Google Ads, open the lead form, then **Export leads from Google Ads**, and **Webhook integration**.
4. Paste the **Webhook URL** and the **Key**, and press **Send test data** there.
5. Back in the CRM, the tab **Leads** shows the test.
6. Open **Fields** and check where each question goes.

You can use the same address and key in several forms. Use one source for each campaign when you want to compare them.

## Common questions

### Somebody may have seen the key

Press **Make a new key**. The old one goes on working for 24 hours, so you can change it in Google without losing a lead.

### Google says the test failed

Check that you copied the whole key, and that **Take in leads from this source** is on.

### Do I need the Google Ads connection?

Not for leads. It is only for reading what your ads cost. See [what a source costs](connect/lead-source-costs).
