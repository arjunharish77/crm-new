---
title: See what a lead source costs
summary: Read the costs of your ads, type in a fee or set a price per lead, and see the cost of an enrolment.
for: Admins
order: 37
screens: /dashboard/settings/integrations/lead-sources/[id]
keywords: cost per lead, cost per enrolment, spend, ad account, google ads connection, agency fee, price per lead, budget
related: reports/report-marketing, connect/lead-sources, connect/meta-leads
---
Two campaigns bring 50 leads each. One costs half as much, but none of its students join. To see that, tell the CRM what each source costs.

Open the source under **Settings**, **Lead sources**, and the tab **Costs**.

![The costs of a source](connect-source-costs)

## Choose how it is paid

- **Costs are typed in below**: press **Add cost**, choose the days and type the amount. A cost for a month is spread evenly over its days.
- **A fixed price for each new lead**: for an agency you pay per lead. People you had already aren't counted.
- **Read from the ad account**: choose the account and the campaigns. The CRM reads the costs of the last 90 days, and then four times a day.

You can type in other costs as well, such as the agency's fee for making the ads.

## Connect the ad account

- **Meta**: the connection you use for the leads reads the costs too, when its token has the right **ads_read**.
- **Google Ads**: add a connection of the kind Google Ads under **Connections**. Your manager account needs a developer token, which Google has to approve.

## See the result

The report **Lead sources** shows the cost per new lead, per opportunity and per enrolment. **Return by lead source** compares the costs with the value you won. See [marketing reports](reports/report-marketing).

## Common questions

### What happens when I change from the ad account to a price per lead?

The costs that were read stay. The price counts for leads that came in after the last day that was read, so no lead costs twice.

### My ad account is in another currency

Then the CRM can't add the costs up. Type them in, in the currency of your workspace.
