---
title: Refuse wrong values, and link two dropdowns
summary: Set limits for a field, or show only the cities of the chosen state.
for: Admins
order: 305
screens: /dashboard/settings/data/fields
keywords: validation, dependent dropdown, state and city, minimum, maximum, format, wrong value, error message, cascading
related: settings/fields, sales/import-leads, marketing/build-form
---
A field can check what people type. It can also change its choices because of another field. Both keep your data clean.

These tabs are only on fields of leads, opportunities and applications, and a tab shows only when it fits the type of the field.

## Example: a mark between 0 and 100

1. Open **Settings**, then **Data model**, then **Objects & fields**.
2. Press the pencil of the field, for example **Class 12 %**.
3. Choose the **Rules** tab.
4. Type 0 in **Smallest value** and 100 in **Largest value**.
5. If you like, write a **Message when a value is refused**, such as "Type the percentage, not the marks".
6. Press **Save changes**.
   ![The rules of the field Class 12 %](settings-field-rules)

For text, you can set the **Shortest length**, the **Longest length** and a **Format**, such as **Digits only**. For dates, you can choose **Today or later** or **Today or earlier**.

## Example: show only the cities of one state

You need two dropdown fields: State and City. City must hold the cities of all states.

1. Press the pencil of City and choose the **Depends on** tab.
2. In **Choices depend on**, choose State.
3. For each state, tick its cities.
4. Press **Save changes**.

Now a person who chooses Karnataka sees Bengaluru and Mysuru, not Pune.

> Note: a city that you tick for no state is always offered.

Does City [add new values by itself](settings/fields#let-a-dropdown-grow-by-itself)? Then a lead from outside may bring a city under another state. It is saved, and the city is offered under that state too.

## Common questions

### What happens to old values that break the new rule?

They stay. The CRM checks them only when somebody edits them.

### Where do the rules work?

On forms, in imports, and when another system sends data. The preview of an import tells you which rows will be refused.

### I don't see the "Depends on" tab. Why?

The field is not a dropdown, or it belongs to an activity.
