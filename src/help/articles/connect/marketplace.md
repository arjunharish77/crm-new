---
title: Add an app to your workspace
summary: Register an app your developers made, approve what it may do, and look after installed apps.
for: Admins, with a developer
order: 50
screens: /dashboard/settings/integrations/marketplace
module: Marketplace
keywords: marketplace, app, install, register app, permissions, sync, deliveries, custom app
related: connect/integrations, connect/api-keys, connect/webhooks
---
An app connects another system more deeply than a webhook. It can hear about events, read or change records, and show its own reports. Open Settings › Integrations › **Marketplace**.

## The three tabs

- **My apps** has the apps your workspace registered.
- **Requests** has the apps that wait for your approval.
- **Catalog** has apps that others published.

## Register your own app

1. Press **Register app**.
   ![The Register app window](connect-marketplace-new)
2. Type a **Name** and choose a **Category**.
3. Tick the events the app should hear about, and type its **Webhook URL**.
4. Under **What the app may read or change**, tick only what it needs.
5. Press **Register**.
6. Copy the secrets that are shown, and give them to the developer in a safe way.

## Approve an app

An app can do nothing until it is approved.

1. Open **Requests**.
2. Read what the app wants to do.
3. Mark it as reviewed.
4. Approve it, or say no.

If an app later wants to do more, it asks again here.

## Look after it

The menu of an app has **Health and usage**, **Deliveries** and **Sync settings**. **Suspend** stops it for a while. **Uninstall** removes it for good. If an automation still uses the app, the window names it first, because that step then does nothing.

## Common questions

### Is an app from the catalog safe?

You decide what it may read or change. Look at that list before you approve, and don't approve an app you don't know.

### I don't see the Marketplace

It isn't turned on for your workspace.
