---
title: Build a voice bot
summary: Give the bot a job, its words, its hours and a number, test it, then make it live.
for: Admins and people who manage voice bots
order: 70
screens: /dashboard/voice-bots, /dashboard/voice-bots/[id]
keywords: create bot, make bot, opening line, persona, knowledge, go live, test call, providers, claude, groq, sarvam, google voice, keys
related: calls/voice-bots, calls/voice-bot-calls, settings/phone-system
module: Voice bots
---
You need Plivo as your [phone system](settings/phone-system), and keys for the AI and voice services.

## Add the keys once

1. Open **Voice bots**, then **Providers**.
2. For each service you use, sign in to its own website and make a key in the part for API keys. The card says where. Paste it in the card and save.
3. Press **Test connection**.

You need Groq or Sarvam to hear the caller, Claude or Groq to talk, and Google or Azure for the voice.

> Important: put keys only in this form. Never send a key by chat or email.

## Create the bot

1. Open **Bots** and press **Create bot**.
2. Type a name and what the bot should do.
   ![The Create voice bot window](calls-bot-new)
3. Press **Create bot**. It starts as a draft.
4. Go through the tabs:
   - **Basics**: the AI, the languages and voices, and which details of the student the bot may use.
   - **Conversation**: the opening line, how the bot behaves, its goal and rules, and when to hand over to a person.
   - **Fields**: what the bot must find out, such as the course or the intake.
   - **Mapping**: which answers to copy to the lead or opportunity.
   - **Knowledge**: what the bot can answer from: your own questions and answers, documents, web pages or programmes.
   - **Calling**: days and hours, the number, how often to try again, calls per day, and the countries the bot may call.
5. Save your changes.

![When and how often the bot calls](calls-bot-calling)

## Test it, then go live

1. Press **Test call** and talk to the bot with your microphone. Nobody is called.
2. In the **Calls** tab, press **Call my phone** to hear it on a real call.
3. Press **Go live**, and again to confirm.

If **Go live** can't be pressed, the box **Before this bot can go live** lists what is missing.

## Common questions

### Go live says a source is already called by another bot. What do I do?

A lead source can belong to one live bot only. The message names the other bot. Take the source out of one of the two, on its **Calling** tab under **New enquiries**, and try again.

### The bot says something wrong. What do I change?

Put the right answer in **Knowledge**. The bot takes facts only from there and from the student's details. For anything else it offers that your team will confirm.

### How do I stop a bot?

Press **Pause**. It takes no new calls until you press **Resume**. **Archive bot** in the menu with three dots puts it away.
