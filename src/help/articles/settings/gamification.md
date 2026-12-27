---
title: Set up points, badges and rewards
summary: Give points for good work, add badges and rewards, set daily limits and choose who takes part.
for: Admins
order: 820
screens: /dashboard/settings/rewards/gamification
module: Gamification
keywords: levels, manager review, hide partner names, gamification, point rules, badges, rewards, daily cap, participants, motivation, leaderboard
related: settings/targets, rewards/my-points, rewards/leaderboard, rewards/rewards-shop, marketing/build-automation
---
Points make good habits visible. For example: 5 points for each campus visit that is logged, and 25 for a paid fee. Open Settings › Rewards & payouts › **Gamification**.

![Point rules](settings-insights-points)

## Give points

1. In **Point rules**, press **Add rule**.
   ![The Add point rule window](settings-insights-points-new)
2. Type a **Name**.
3. Under **What counts**, choose what somebody does, such as an activity that is created.
4. Under **Audience**, choose everyone, staff only or partners only.
5. Choose the **Points**.
6. Add **Award conditions** to narrow it down, such as only campus visits.
7. Press **Save**.

If two rules fit, the points of both are added up.

> Important: Points are given by an automation. Make one that starts at the same event, and add the steps **Award gamification points** and then **Evaluate badges**. See [Build an automation](marketing/build-automation).

> Tip: to reward a number reached in a week or a month, such as 50 connected calls, make [a target](settings/targets) instead. It needs no automation.

## Badges and rewards

- **Badges** are for reaching a number, such as 10 won opportunities in 30 days. Press **Add badge**. Somebody gets the same badge at most once in those 30 days.
- **Rewards** is what people can ask for with their points. Press **Add reward**, then type a name and what it costs.
- **Reward requests** at the top opens the requests that wait for you.

## Keep it fair

Under **Guardrails**:

- **Daily cap** is the most points one person gets in a day.
- **Duplicate window** counts the same thing on the same record once in that time.
- **Manager review above** asks for a second look. A rule that gives more points than this waits in [Approvals](my-work/approvals) for the person's manager or an admin. After a yes the person gets all the points, also above the daily cap. Type 0 and nothing waits.

Under **Participants**, choose who takes part: all, or only some people, teams or partner companies.

## Levels and the leaderboard

- **Levels** have a name, a colour and the points where they start. People see their level on [My points](rewards/my-points) and on the [leaderboard](rewards/leaderboard). A level counts every point a person has earned. Spending points doesn't lower it.
- **Leaderboard** decides **Who is ranked**: staff only, partners only, or staff and partners. **Opens with** is the period people see first. They can choose another one.
- With **Hide the names of partners** on, a partner shows as "Partner 1". Partners never see the leaderboard themselves.

Press **Save settings** when you changed one of these tabs.

## Common questions

### Nobody gets points. Why?

Check that the rule is active, that an active automation awards points at that event, and that the person takes part. Look also in **Approvals**: big amounts wait there.

### Which rules should I start with?

Two or three. Reward what helps students, such as visits and finished follow-ups, and not only the number of calls.
