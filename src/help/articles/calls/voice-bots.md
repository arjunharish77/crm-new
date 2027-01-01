---
title: What voice bots do
summary: An AI voice that calls your students, answers calls, and writes down what they said.
for: Admins and people who manage voice bots
order: 60
screens: /dashboard/voice-bots
keywords: ai calls, ai agent, robot call, automatic call, ivr, voice agent, call with voice bot, bulk calls, stop calling
related: calls/build-voice-bot, calls/voice-bot-calls, settings/roles
module: Voice bots
---
A voice bot is an AI voice that talks on the phone in Hindi and English. For example, it can call every new enquiry, ask which course they want, and book a counselling session. After the call you find a summary on the student's page.

![The voice bots of a workspace](calls-bots)

## The parts of the Voice bots page

- **Overview**: how many calls, how many were answered, what came of them, and how much of the free limits and the budget is used.
- **Bots**: the bots you have. A **Draft** calls nobody. Only a **Live** bot makes and takes calls.
- **Numbers**: who answers each phone number: **People**, **Bot**, or **People, then bot**.
- **Holidays**: days when bots don't call.
- **Limits**: how many minutes a day all bots together may talk, in the calls they make and in the calls they answer.
- **Providers**: the AI and voice services the bots use, with their keys.

## Ask a bot to call someone

1. Open a lead or an opportunity. Open the menu with three dots at the top and press **Call with voice bot**.
2. Choose the bot. You see its days, hours and daily limit.
   ![The Call with voice bot window](calls-bot-start)
3. Press **Start the call**.

To call many people, tick them in the leads or opportunities list and choose **Call with voice bot**. A bot can also call new enquiries by itself, and you can use one in a [call campaign](settings/call-campaigns).

## Common questions

### When does the bot call?

Only in its own calling hours. A call you start in the evening waits until the next morning.

### Can a bot call another country?

Only when you allow it. A bot calls numbers of your workspace's own country. To add others, open the bot, then **Calling**, then **Countries this bot may call**. Calls abroad cost more. Bots never call premium-rate or special numbers.

### How do I keep the cost of calls under control?

Open **Voice bots**, then **Limits**, and set **Minutes a day**. There are two limits, and each starts at 600 for the whole workspace:

- **Calls bots make**: at the limit, waiting calls go out on the next calling day.
- **Calls bots answer**: at the limit, calls go to your people if your phone settings name somebody. Other callers hear that nobody can take the call.

Admins get a message at 80% and at the limit.

### Somebody calls our bot again and again

One number reaches a bot for at most 5 calls an hour and 15 a day. After that the caller hears a short message instead.

### What if a student wants to talk to a person?

The bot can hand over the call. It rings the owner of the lead first, then people of the team who are online. It leaves out people who are outside their working hours or at a limit in [Agent capacity](settings/agent-capacity), unless nobody else is free. If nobody answers, it makes a callback task.

### What if a student says "don't call me"?

The bot stops calling that number. This is only for bot calls. To stop your team too, see [Do not contact](messages/do-not-contact).

### Why don't I see Voice bots in my menu?

You need the Manage level for **Voice bots** on your role, and the workspace needs the module. With the Use level you can still start calls from a lead.
