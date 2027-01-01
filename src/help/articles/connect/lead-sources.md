---
title: Get leads from ads and agencies
summary: What a lead source is, how to add one, and how to follow what each one sends.
for: Admins
order: 32
screens: /dashboard/settings/integrations/lead-sources, /dashboard/settings/integrations/lead-sources/[id]
keywords: lead source, facebook, instagram, meta, google ads, lead ads, agency, campaign, cost per lead, missed leads, refused leads
related: connect/ad-results, connect/meta-leads, connect/google-ads-leads, connect/agency-leads, connect/capture-rules, connect/lead-source-costs
---
You run an ad for the MBA course on Instagram, and an agency calls students for you. Add each of them as a lead source. Their leads then come into the CRM by themselves, and you see which one brings students.

## Add a source

1. Open **Settings**, then **Lead sources**, and press **Add source**.
   ![The Add source window](connect-source-new)
2. Choose where the leads come from: Facebook and Instagram, Google Ads, or an agency.
3. Type a name, for example "MBA admissions campaign", and press **Add source**.
4. On the page that opens, the tab **Setup** shows how to connect it. See [Facebook and Instagram](connect/meta-leads), [Google Ads](connect/google-ads-leads) or [agencies](connect/agency-leads).
5. Choose what is made of each lead: a lead, or a lead and an opportunity.
6. Choose who gets the leads: your assignment rules, a team in turn, or one person.

## Match the fields

Every sender has its own names for a phone number or a course. Fields with a usual name are matched by themselves.

1. Open the tab **Fields**.
2. For each name that says **Not matched yet**, choose where it goes, or choose **Leave out**.
3. Under **The same for every lead**, add what is always true, for example the course of this campaign.
4. Press **Try it out** to see what would become of a lead. Nothing is saved.

![Matching the fields of a source](connect-source-fields)

## See what came in

The tab **Leads** lists every lead with what became of it: **New lead**, **Lead updated**, **No change** or **Refused**, with the reason. After you repaired the cause, press **Try again** next to one, or **Try refused again** for all.

## Tell the ad which leads did well

The tab **Results** sends back which leads applied or enrolled, so the ad finds more people like them. See [Tell Google and Meta which leads did well](connect/ad-results).

## Common questions

### The person is a lead already. What happens?

The lead is updated by your [capture rules](connect/capture-rules), and a line on its page shows what came in. The first source keeps the credit.

### What if one of the values is wrong?

The value is left out, and the lead is saved without it. The line on the lead's page shows what was sent. Only a lead without a right phone number or email is refused.

### How should dates be written?

With the day first: 05/03/2027 is 5 March. 2027-03-05 and 5 March 2027 are fine too. A month alone, such as March 2027, isn't a date and is left out.

### Can I stop a source for a while?

Yes. Turn off **Take in leads from this source** in **Setup**.

### A value isn't in our dropdown yet. What happens?

It is saved with the lead. If the field [adds new values by itself](settings/fields#let-a-dropdown-grow-by-itself), the value also becomes an option.

### Two ads write the same source in two ways. Can I join them?

Yes, see [Keep the list of sources tidy](settings/sources).

### Do my test leads count?

No. A test from Meta or Google is listed as **Test**, and nothing is made of it.
