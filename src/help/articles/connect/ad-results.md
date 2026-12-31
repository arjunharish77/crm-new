---
title: Tell Google and Meta which leads did well
summary: Send results such as applied or won back to your ads, so they bring more students like them.
for: Admins
order: 37
screens: /dashboard/settings/integrations/lead-sources/[id]
keywords: conversion, offline conversions, conversions api, pixel, dataset, ad results, optimise ads, qualified lead, enrolled, send results
related: connect/lead-sources, connect/meta-leads, connect/google-ads-leads, connect/lead-source-costs
---
An ad only knows who filled in the form, not who enrolled. When the CRM tells Google or Meta which leads did well, they look for more people like them.

## Switch it on

1. Open **Settings**, then **Lead sources**, and open a source from Google Ads or from Facebook and Instagram.
2. Open the tab **Results**.
   ![The Results tab of a source](connect-ad-results)
3. Under **Where they go**, press **Change** and choose the ad account, or Meta's dataset.
4. Under **What counts**, press **Add result**. Choose when it counts: a lead gets a status, an opportunity gets to a stage, or an opportunity is won.
5. For Google, choose the conversion action. For Meta, type the name it should have there.
6. Add a value if you like: a fixed amount, or the amount of the opportunity.
7. Press **Check** or **Send a test**. Then turn on **Send results**.

Only what happens after you switch it on is sent. Each result is sent once for a lead.

## See what was sent

The list below shows each result with its state: **Waiting**, **Sent**, **Left out** or **Refused**, with the reason. After you repaired the cause, press **Send again**.

## Leads that came another way

Choose **Leads that came another way** at the top to send results of leads that didn't come from this ad, for example from your website. Their email and phone go out scrambled. You have to confirm that these students agreed to it. Your name and the time are kept.

## Common questions

### What does Google or Meta learn about a student?

For a lead from the ad itself, only the ad's own number of that lead and the result, where there is one. Never notes, marks or other fields.

### Who is left out?

Everybody marked as do not contact, everybody who withdrew their consent, and everybody whose data was erased.

### Google says the connection has no right to do this

The connection's refresh token needs the right for the Data Manager API as well as for Google Ads. Make a new token with both, and enter it under **Connections** on the Lead sources page.
