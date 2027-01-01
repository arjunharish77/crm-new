---
title: Let people use the CRM from Claude or ChatGPT
summary: Turn AI apps on, choose who may read and who may change, hide contact details, and see what was done.
for: Admins
order: 60
screens: /dashboard/settings/integrations/ai-apps
module: AI apps
keywords: ai, claude, chatgpt, mcp, read only, read and change, access, limits, prompts, activity, notice
related: connect/connect-claude, connect/what-ai-can-do, connect/ai-agents, my-work/ai-requests
---
Your team can ask Claude or ChatGPT questions about the CRM, such as "Which of my leads did nobody call this week?". You decide who may do it, with which app and how much. Open Settings › Integrations › **AI apps and agents**.

![Who may use an AI app](connect-ai-people)

## Turn it on

1. Press **Read the notice**. It says what is sent to the AI companies. Accept it if you agree.
2. Open **Apps** and tick the apps people may connect. Every other app is refused.
3. Open **People** and choose the access of each person.
4. Ask those people to [connect their app](connect/connect-claude).

## Three levels for each person

| Level | What the AI app can do for them |
|---|---|
| **Off** | Nothing. Everybody starts like this |
| **Read only** | Answer questions about records they can open |
| **Read and change** | Also add and change records they may change |

An AI app never gets more than the person has. Somebody who sees only their own leads gets only those.

**Read and change** works only when **Let AI apps change records** is on, in the tab **Settings**.

## Messages and calls after an AI change

An AI app adds a lead, and your automation wants to send a welcome message. Who decides if it goes out? In **Settings** you find **Changes made by an AI app may set off messages and calls**.

- **Off** (the start): the message, first call or voice bot call waits in [AI requests](my-work/ai-requests) until a person confirms it. Notes, tasks and status changes run at once.
- **On**: it goes out as after a change by a person, without anybody looking at it first.

Leave it off unless you trust every text that reaches your records. Words in a form or a message can mislead an AI app.

A new or changed phone number or email of a record always waits for a person, whatever you choose here.

> Note: a marketing campaign that you scheduled goes to everybody who fits it on that day, also to leads an AI app added. Changes in other systems that listen to your CRM aren't held either.

People who may build [portals](service/portals) can also change a draft and put it on staging that way. No AI app can publish to live. See [Build a portal with an AI app](service/portal-ai).

## Phone numbers and emails

They are hidden in every answer, also inside notes. **Show phone numbers and emails** in **Settings** changes that for everyone. They then go to the company behind the AI app. Leave it off unless people really need it.

## The other tabs

- **Prompts**: ready questions your team can pick. Add your own, such as "Prepare a parent call".
- **Connections**: who has connected which app. Press **Disconnect** to stop one at once.
- **Activity**: what each app read or changed, and when. It doesn't show what people typed.
- **Settings**: how much one person may ask and change in a day.
- **Agents**: programs that work by themselves. See [AI agents](connect/ai-agents).

## Common questions

### What happens when I set somebody to Off?

Their open connections are closed at once.

### Can partners use it?

No. AI apps are for the workspace's own people.

### Does the AI company get our data?

It gets what people read or write through the app, such as names, notes and messages. What it does with that is in your agreement with that company.
