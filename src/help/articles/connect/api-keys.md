---
title: Create a key for the API
summary: Give another system its own key, with only the access it needs, and replace or stop it later.
for: Admins, with a developer
order: 40
screens: /dashboard/settings/security/api-keys
module: API access
keywords: api key, developer, token, rotate, revoke, ip allowlist, rate limit
related: connect/api-reference, connect/webhooks, settings/admin-approvals
---
With the API, another program can read and add records in your CRM. It needs a key, which works like a password. For example: your website asks whether a student is already a lead.

## Create a key

1. Open Settings › Security & compliance › **API keys**.
2. Press **New API key**.
3. Type a **Name** that says which system uses it.
4. Under **Module access**, choose **No access**, **Read only** or **Read & create** for each kind of record.
5. Under **IP allowlist**, type the addresses the system calls from, if you know them.
6. Set the **Rate limit** and an end date under **Expires**.
   ![The New API key window](settings-api-key-new)
7. Press **Create key**.
8. Copy the key ID and the secret now. The secret is shown only once.

Give your developer the page [API reference for developers](connect/api-reference). It has every address, field and example.

> Important: A key isn't limited to one person's records. Whoever has it can read everything of the kinds you allowed. Give it as little as possible, and one key to each system.

## Look after your keys

- **Rotate** makes a new secret. The old one works for up to 24 more hours.
- **Revoke** stops a key at once.
- **Last used** shows which keys nobody needs any more.

## Common questions

### Why does Rotate say Awaiting approval?

Your workspace asks for a second admin. After they approve, press **Refresh**, then **Complete rotation**. See [Admin approvals](settings/admin-approvals).

### I lost the secret

It can't be shown again. Rotate the key to get a new one.

### I don't see API keys in Settings

API access isn't turned on for your workspace.
