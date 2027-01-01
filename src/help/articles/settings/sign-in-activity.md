---
title: Check who signs in, and failed sign-ins
summary: See sign-ins, wrong passwords and locked accounts.
for: Admins
order: 220
screens: /dashboard/settings/security/sign-in-activity
keywords: login history, failed login, locked account, unlock, wrong password, lockout, last login, IP address, device
related: settings/users, settings/networks, start/two-step-sign-in, settings/audit-log
---
This page shows who signed in, who typed a wrong password, and whose account was locked. Look here when a colleague says "I can't get in", or once a week to see if anything is strange.

## Look at the sign-ins

1. Open **Settings**, then **Security & compliance**, then **Sign-in activity**.
2. The page shows the last 30 days. Change the dates at the top if you need others.
3. Read the boxes: **Failed sign-ins**, **People with 3 or more failures**, **Lockouts** and **Sign-ins**.
   ![The Sign-in activity page](settings-sign-ins)
4. While somebody is locked, **Locked out now** names them and says how long it still takes.
5. In the list, choose **Failed**, **Signed in**, **Password and two-factor** or **Everything**.

Each row shows the account, what happened, and from where: the address of the network and the browser.

## What to do when something looks wrong

| What you see | What to do |
|---|---|
| One person has many failures | Ask them. They probably forgot the password |
| Failures at night, from a strange place | Give the person a new password |
| A sign-in the person doesn't know | End their sessions and give a new password |
| Many failures on many accounts | Ask everyone to use [two-step sign-in](start/two-step-sign-in) |

You end sessions and make a password link in [Users](settings/users), with the three dots of the person.

## Common questions

### An account is locked. How long does it take?

The page tells you how many wrong passwords lock an account, and for how long. The lock is only at the place the wrong passwords came from. The person can still sign in from another place.

You can end it at once: open [Users](settings/users), press the three dots of the person, and choose **Unlock**. A new password ends it too.

### A person forgot the password. What do I do?

Open Users, press the three dots of the person, and choose **Generate password reset link**.

### Can I allow sign-in only from our office?

Yes. See [sign-in networks](settings/networks).
