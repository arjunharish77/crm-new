---
title: Add your own fields
summary: Keep the details you need, such as study mode or hostel, on leads and more.
for: Admins
order: 300
screens: /dashboard/settings/data/fields
keywords: add new values by themselves, new option, city list, custom field, extra field, dropdown, column, form field, options, key, delete field, where is a field used, required
related: settings/field-rules, settings/sources, sales/application-fields, settings/record-details, settings/permission-templates, marketing/build-form
---
Every business asks for different details. You can add your own fields to leads, opportunities, activities and applications. For example, add "Study mode" with the choices Full time, Part time and Online.

## Add a field

1. Open **Settings**, then **Data model**, then **Objects & fields**.
2. Choose the tab: **Leads**, **Opportunities**, **Activities** or **Applications**.
   ![The fields of a lead](settings-fields)
3. Press **Add field** and type the **Name**.
4. Choose the **Type**.
5. For a dropdown, write the choices in **Options, one per line**. Should the list grow by itself? See [below](settings/fields#let-a-dropdown-grow-by-itself).
6. Turn on **Required on forms** only if people always know the answer.
7. Press **Add field**.
   ![The window for a new lead field](settings-field-new)

The CRM makes the **Key** from the name. Imports, automations and connected systems use it. You can't change it later.

## Which type to choose

| You want to keep | Type |
|---|---|
| One choice from a list | **Dropdown** |
| More than one choice | **Multi-select** |
| A mark or an amount | **Number** |
| Yes or no | **Checkbox** |
| A day | **Date** |
| Free words | **Text** |

> Tip: choose a dropdown when you can. With free text, people write "MBA", "mba" and "M.B.A.", and your reports count three courses.

## Let a dropdown grow by itself

An agency sends you leads with a city that isn't in your list yet. Turn on **Add new values by themselves** in the window of a dropdown or multi-select field. The new city then becomes an option, and people can choose it everywhere, also in filters.

| Where the value comes from | Is it added? |
|---|---|
| Ads, agencies, the API, connected apps, webhooks | Yes |
| A file you import | Yes. The preview names the new options first |
| A screen, a form, a portal, an AI app, an automation | No |

- Capitals and spaces make no difference: "pune" is saved as "Pune" when Pune is there.
- A list can have up to 500 options. When it is full, the admins get a notification. New values are still saved with the lead.
- Do the choices depend on another dropdown? The new one is offered under the value it came with, for example the city under its state.

## A field for one type only

To add a field only to MBA opportunities, open [Opportunity types & stages](settings/opportunity-types) and press **Fields** in the row. [Activity types](settings/activity-types) have the same button. For applications, open the program in the [product catalog](settings/catalog) and its tab **Fields**.

## Common questions

### How do I change the order?

Drag the row up or down. Forms and records use the same order.

### Can I delete a field?

Yes, with the bin. First the CRM tells you how many records have a value in it, and where it's still used: forms, portals, automations, views, lists, reports, messages and more. Change those first. Nothing is deleted until you press **Delete field**.

![The window before a field is deleted](settings-field-delete)

The field then leaves forms, records, filters and imports, and you can't see the saved values any more. You can't bring it back, so [export the leads](sales/export-leads) first.

### Can I change the type later?

Yes, but the old values stay as they are. Text that was typed before doesn't become a number.

### Where does the new field show?

On forms and in imports. To show it in the **Details** box too, open [record details](settings/record-details).
