---
title: Who sees which records
summary: Own, team or all records, the manager's view, and sharing, with an example.
for: Admins
order: 125
screens: /dashboard/settings/access/roles
keywords: visibility, can't see lead, own records, team records, all records, reporting line, manager, hierarchy, share a lead, data access
related: settings/roles, settings/teams, settings/access-check, settings/users
---
Two counsellors can have the same buttons but see different leads. This page explains why, and what to change when somebody sees too much or too little.

## The three ways to see a record

A person sees a lead or an opportunity when one of these is true:

- **The role allows it.** The role's **Records they see** is **Own records only**, **Team records** or **All records**. A team here means the people with the same **Team** in [Users](settings/users).
- **They are the owner's manager.** A manager sees the records of everyone below them, on every level.
- **Somebody shared it with them.** On a lead or an opportunity, open the menu and choose **Share**. You can choose people or teams.

Activities follow their lead. If you can see the lead, you can see its history.

## Example

Demo Counsellor 1 and Demo Counsellor 2 have **Own records only**. Both have Demo Manager as **Manager**. The manager's role is also **Own records only**.

| Person | Sees the leads of |
|---|---|
| Demo Counsellor 1 | Demo Counsellor 1 |
| Demo Counsellor 2 | Demo Counsellor 2 |
| Demo Manager | All three |

Now Demo Counsellor 1 shares one lead with Demo Counsellor 2. Demo Counsellor 2 sees this one lead too, and nothing else from Demo Counsellor 1.

## Change what a person sees

1. Look at [the access check](settings/access-check) of the person first. It tells you the reason.
2. To change it for everyone in a role, change **Records they see** in [the role](settings/roles).
3. To change it for one person, change their **Team** or **Manager** in Users.

## Common questions

### A person has "Team records" but sees only their own. Why?

They probably have no **Team** in Users. Choose one there. Adding them on the team page is not enough.

### Does the view go up as well?

No. A counsellor doesn't see the records of their manager, or of other counsellors with the same manager.

### If they see a record, can they change it?

Only if their role lets them. With **View only** for Leads, they can look but not change.

### What do partners see?

Only their own records. The manager's view doesn't work for partner logins.
