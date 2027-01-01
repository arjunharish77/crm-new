---
title: Set up the AI assistant
summary: Connect an AI service, set a spending limit, and choose where your team can use it.
for: Admins
order: 550
screens: /dashboard/settings/messaging/ai-assistant
keywords: openai, gpt, llm, api key, model, spend limit, summarise, draft message, prompt, ai cost
related: sales/lead-page, reports/build-report, connect/ai-apps, my-work/approvals
module: AI Copilot
---
The AI assistant can sum up a student's history, prepare notes for a call and draft a message. It is off until an admin turns it on. A person starts every action, and nothing is sent or saved until they confirm it. Your team finds it in the menu on a lead's or an opportunity's page.

You need an account with an AI service, or a server of your own.

1. Open **Settings** › **Messaging & AI** › **AI assistant**.
   ![The AI assistant settings](settings-ai-assistant)
2. Turn on **Turn on the AI assistant**.
3. Choose a **Provider mode**: an outside service, or your own server.
4. Fill in **Model name**, **API key** and **Endpoint URL**. You find them on the website of your AI service, in the part for developers.
5. Under **Limits**, type a **Daily spend (USD)** and a **Monthly spend (USD)**. An empty month means the standard limit of 25 dollars. An empty day means no limit for the day.
6. Under **Where it can be used**, choose **Leads**, **Opportunities** and **Reports**.
7. Press **Save settings**, and then **Test connection**.

> Important: put the key only into this page. Never send it by chat or email. The CRM doesn't show it again.

## Who checks the messages

With **Require a second admin's approval** on, a message that the AI drafted waits for an admin before it goes out. Messages of admins themselves don't wait.

## See what it costs

Open **Usage and cost**. It shows the requests, the failures and the estimated cost, and how much of your limits is used. Admins get a notification at 80% of the month's limit, and when it is reached.

## Common questions

### What happens when the limit is reached?

The assistant refuses new requests until the next day or month, or until you raise the limit. The rest of the CRM works as before. Voice bots have [limits of their own](calls/voice-bots).

### The assistant gives no answer. What now?

Read the message, it says why:

- "Ran out of room": raise **Max tokens** in these settings, or choose another model.
- "No credits left": add credits on the website of your AI service.
- "Took too long" or "can't be reached": try again later. If it stays, press **Test connection**.

### How long can my instructions be?

Up to 2,000 characters, for a draft and for a report you describe. Near the end you see how many you have typed.

### Does student data go to the AI service?

Yes. The assistant sends what it needs for the task, such as the history of that lead. Choose a service that your organisation trusts, or use your own server.

### Can I change how it writes?

Yes. Under **Prompt templates** you can save your own instructions for a task. Until then the built-in ones are used.

### Is this the same as Claude or ChatGPT in my own app?

No. That is a different connection. See [AI apps](connect/ai-apps).
