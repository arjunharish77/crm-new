---
title: Sync users from your company directory
summary: Let your identity provider add and turn off CRM users (SCIM).
for: Admins with an IT team
order: 160
screens: /dashboard/settings/access/provisioning
keywords: SCIM, provisioning, identity provider, directory, Okta, Entra, Azure AD, automatic users
related: settings/users, settings/teams, connect/api-keys, settings/roles
module: API access
---
Bigger companies keep a central list of employees in an identity provider. With SCIM, this list adds people to the CRM and turns them off again when they leave. Your IT team sets it up. If you add people by hand, you don't need this page.

## Before you start

- Your workspace needs API access. Without it, the page isn't in your menu.
- You need an [API key](connect/api-keys) with access to **Users (SCIM provisioning)**.

## Set it up

1. Open **Settings**, then **Users & access**, then **User provisioning (SCIM)**.
2. In **Setup**, copy the **SCIM address**. Put the web address of your CRM in front of it.
   ![The setup for user provisioning](settings-scim)
3. Give the address and the API key to your IT team. They put both in the identity provider.
4. Choose the **Default role**. New people get it when their role is not in the identity provider and their team has no default role.

Groups from your identity provider become [teams](settings/teams). In a team you can choose a **Default role** and a **Default sales group**, so new members get them automatically.

## Check that it works

- **People** shows who came from the directory and when they were last updated.
- **Sync log** shows what happened. Press **Refresh** to see the newest entries.

> Important: treat the API key like a password. Anybody who has it can add users.

## Common questions

### Can people sign in with their company account?

No. This only adds and turns off the accounts. People still need a CRM password. Set it in [Users](settings/users).

### Which default role should I choose?

The one with the fewest rights. You can give more later. Never choose an admin role.

### A person left. Is their work handed over?

No. Their account is turned off. Open Users, press the three dots of the person, and use **Hand over records**.
