---
title: Add people and change their accounts
summary: Invite people, change their role or team, and turn off an account.
for: Admins
order: 100
screens: /dashboard/settings/access/users
keywords: invite, add user, employee, deactivate, remove user, unlock, locked account, reset password, left the company, hand over, leave, resend invitation
related: settings/roles, settings/teams, settings/access-check, settings/record-access
---
Everybody who works in the CRM needs an account. Here you add new people, change what they can do, and turn off the account of a person who leaves.

![The list of users](settings-users)

## Invite a person

1. Open **Settings**, then **Users & access**, then **Users**. Press **Invite user**.
2. Type the **Full name** and the **Email**.
3. Choose **Set a temporary password** and tell it to the person, or choose **Email an invitation**. The link in the email works for 3 days, one time.
4. Choose the **Role**. It decides what the person can use and see.
5. Choose the **Team** and the **Manager**. A manager also sees the records of the people below them.
6. Press **Invite user**.
   ![The Invite user window](settings-user-invite)

Leave **Permission template override** on **Use role template**, unless this one person needs [other rules](settings/permission-templates).

## Change an account

Press **Edit** in the row. You can change all except the email. When somebody is on leave, turn off **Available for lead/opportunity assignment**. Then [assignment rules](settings/assignment-rules) skip them.

The three dots in the row have more:

![The menu of a user](settings-user-menu)

- **Unlock** shows only while somebody is locked. See below.
- **Generate password reset link** gives you a link. Send it to the person yourself. It works once.
- **Reset two-factor sign-in** helps when the person lost their phone.
- **View active sessions** shows where they are signed in. You can end a session with **Revoke**.

## When a person is locked out

After too many wrong passwords or codes, the list says **Locked until** and a time beside the name.

1. Ask the person if it was them.
2. Press the three dots, then **Unlock**. They can try again at once.

If it wasn't them, give them a new password too.

## When a person leaves

1. Press the three dots, then **Deactivate user**. They can't sign in any more.
2. A window asks who gets their work. Choose the **New owner**.
3. Choose what to hand over: leads, open opportunities, tasks, cases, applications and internal tickets.
4. Press **Hand over**.

Press **Not now** to do it later with **Hand over records**. Closed work stays with the old person, so your reports stay right. Private internal tickets that you can't open aren't counted here. They are shared out again within their category.

## Common questions

### Can I delete a user?

No. You turn the account off. With **Reactivate user** the person can sign in again with the old password.

### The invitation has expired. What now?

Press the three dots, then **Resend invitation**.

### Why can't I deactivate myself?

This protects you from locking everyone out. A workspace always keeps one active admin. Ask another admin to do it.
