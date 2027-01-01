---
title: Let a program work by itself
summary: An agent is a program with its own key. Choose whose records it uses, what it may do, and who looks after it.
for: Admins, with a developer
order: 80
screens: /dashboard/settings/integrations/ai-apps
module: AI apps
keywords: morning brief, daily summary, agent, automation, ai agent, key, robot, bot, renew, responsible
related: connect/ai-apps, connect/what-ai-can-do, my-work/ai-requests
---
A person uses an AI app by chatting. An agent works without anybody typing. For example: a program that writes a summary of the new leads every morning.

## Add an agent

1. Open Settings › Integrations › **AI apps and agents**, and the tab **Agents**.
2. Press **Add agent**.
   ![The Add agent window](connect-agent-new)
3. Type a **Name**. It shows in the history of everything the agent changes.
4. Under **Looked after by**, choose the person who is responsible.
5. Under **Records**, choose the records of one person, of one team, or all. It sees nothing else.
6. Open **What it may do** and tick only what it needs.
7. Press **Add agent**.
8. Copy the key and the address now, and put them into the program. The key isn't shown again.

> Important: Don't send the key by email or chat. Whoever has it can do what the agent may do.

## A morning brief for a manager

An agent can write a short summary before work starts: what is overdue, which new leads nobody has contacted, who is behind on targets, and how the last working day went.

1. Add an agent for this manager. Under **Records**, choose the records of that person.
2. Open **What it may do** and tick **Numbers for a morning brief** and **Leave the morning brief in the CRM**.
3. In the program, set the time and use the ready instruction **Morning brief**.

The brief arrives in the notifications of that manager, and nobody else gets it. For three managers, add three agents.

## What keeps it safe

- Some actions, such as sending an email or changing a phone number, wait until a person confirms them. So do messages and calls that its changes would start, unless your admin allows them. Choose that person under **Confirms its requests**. They find them in [AI requests](my-work/ai-requests). When that person can't open the record, or may not see a detail of it, an admin decides.
- An agent stops after 90 days. Renew it if you still need it.
- It stops when the person who looks after it leaves.
- **Switch off** in its menu refuses its key at once.
- It has its own daily limits.

## Common questions

### Somebody may have seen the key

Choose **Replace the key** in the agent's menu. Untick the choice that keeps the old key working, so that it stops at once.

### Can I delete an agent?

No. Switch it off. Its history stays readable.

### Can an agent build a portal?

No. Only a person can do that, with their own AI app. See [Build a portal with an AI app](service/portal-ai).

### Do I need an agent for my own questions?

No. Connect [your own AI app](connect/connect-claude).
