---
title: Decide what each role can do
summary: Make roles for counsellors, managers and admins, with the right access.
for: Admins
order: 120
screens: /dashboard/settings/access/roles
keywords: role, permission, rights, access level, admin rights, view only, read only, allow, block
related: settings/record-access, service/portals, settings/permission-templates, settings/access-check, settings/users
---
A role is a set of rights with a name, such as "Counsellor". Each person has one role. When you change the role, the change counts for everyone who has it.

A role answers two questions:

- What can they use? For example leads yes, payouts no.
- Whose records do they see? Their own, their team's, or all. Read [who sees which records](settings/record-access).

## Make a role

1. Open **Settings**, then **Users & access**, then **Roles & permissions**. Press **Create role**.
2. Type the **Role name**.
3. Choose **Records they see**.
4. Under **What they can use**, choose a level for each part.
5. Turn on **Extra rights** only if they need them.
6. Save the role, then give it to people in [Users](settings/users).
   ![The window of the Counsellor role](settings-role-window)

| Level | What it means |
|---|---|
| **No access** | Hidden. They can't see or change it |
| **View only** | They can look, not change |
| **Create and edit** | They can add and change, not delete |
| **Full** | Everything, also delete |
| **Not limited** | This role sets no limit here |
| **Not set (no access)** | Only at **Portals**: closed until you choose a level |

Some parts have levels with names of their own. **Portals** has **Work on submissions**, **Build** and **Manage**. See [What portals are](service/portals).

> Important: **Admin & Settings** on **Full** makes every person with this role an admin. They can change all settings and all users.

## Example: a counsellor

Demo Counsellor 1 works with leads but must not delete them or see payouts:

- **Records they see**: **Own records only**
- **Leads**, **Opportunities**, **Activities**, **Tasks**: **Create and edit**
- **Reports**: **View only**
- **Payouts**, **Admin & Settings**: **No access**

## Common questions

### Does "All records" make somebody an admin?

No. They see all records, but Settings stays closed. Only **Admin & Settings** on **Full** makes an admin.

### Why can't I delete a role?

Somebody still has it. Give them another role in Users first. A deleted role can't be brought back.

### Can I hide only the phone number?

Yes, with a [permission template](settings/permission-templates).

### How do I check the result?

Use the [access check](settings/access-check) for one person of this role.
