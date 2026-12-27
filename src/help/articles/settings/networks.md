---
title: Allow sign-in only from your networks
summary: Let people use the CRM only from the office or from your VPN.
for: Admins
order: 260
screens: /dashboard/settings/security/networks
keywords: IP address, office only, VPN, whitelist, allowlist, block IP, work from home, restrict login
related: settings/sign-in-activity, start/two-step-sign-in, connect/api-keys
---
You can say that the CRM works only from your office network or your VPN. A person at home, or somebody with a stolen password, then can't sign in.

> Important: this also stops your own people who work from home or on their phone's internet. Tell the team before you turn it on.

## Turn it on

1. Open **Settings**, then **Security & compliance**, then **Sign-in networks**.
2. In **Approved networks**, type the address of your office. Use one line for each address or range.
3. If you are in the office now, press **Add my current address**.
4. Turn on **Only allow sign-in from approved networks**.
5. Decide about **Also apply to partner users**. Turn it off if your partners work from their own offices.
6. Press **Save**.
   ![The Sign-in networks page](settings-networks)

Ask your internet company or IT team for a fixed address. Without one, your address can change, and then nobody can sign in.

**Blocked networks (optional)** are always refused, also when they are inside an approved range.

## Common questions

### What happens to people who are signed in now?

If they are outside the approved networks, they are signed out at their next click.

### Can I lock myself out?

The CRM doesn't save a list that would block you. But if the office address changes later, everyone is locked out. Then ask your CRM provider for help.

### Does this change my connected systems?

No. API keys have their own list of addresses. See [API keys](connect/api-keys).

### What is an address, such as 203.0.113.7?

It is the number of your network on the internet. The page shows the one you are using now, after **You are on**.
