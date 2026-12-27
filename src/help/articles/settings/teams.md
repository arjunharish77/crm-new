---
title: Make teams and set their working hours
summary: Group people who work together, and choose when they get new leads.
for: Admins
order: 110
screens: /dashboard/settings/access/teams
keywords: team, department, branch, shift, office hours, group people, working time
related: settings/team-page, settings/users, settings/record-access, settings/sales-groups
---
A team is a group of people who work together, for example "Admissions – South". Teams decide who can see whose records, when people get new leads, and how reports are split.

![The list of teams](settings-teams)

## Make a team

1. Open **Settings**, then **Users & access**, then **Teams**. Press **Create team**.
2. Type the **Team name**.
3. If the team works fixed hours, fill in **Start** and **End** and tick the days. [Assignment rules](settings/assignment-rules) skip the team outside these hours.
4. Press **Create team**.
   ![The Create team window](settings-team-new)

The part **SCIM group sync defaults (optional)** is only for companies that [sync their users](settings/scim). Leave it empty if you don't know it.

## Put people in the team

There are two ways, and the [team page](settings/team-page) shows both:

- **Main team**: open [Users](settings/users), press **Edit**, and choose the **Team**. A person has one main team. It decides which records they see and which working hours count.
- **Also in this team**: open the team and press **Add member**. A person can be added to several teams. Do this also for people whose main team it is, if a voice bot hands calls to the team, or if you share views with it.

Both count in the numbers on the team page, and both can take the team's calls.

> Important: adding someone to a team here never changes which records they see. If a person can't see the team's records, check the **Team** in Users first.

## Common questions

### Can a person be in two teams?

Yes. In Users you choose one main team. You can add the person to other teams with **Add member**.

### Which working hours count for someone in two teams?

The hours of the main team. A person with no main team goes by the teams they were added to, and gets leads while one of them is working.

### What happens when I delete a team?

The people and their records stay. They are only without a team, so a person with **Team records** sees only their own. Before you confirm, the window shows what still uses the team, such as a call campaign or a WhatsApp number. You can't undo it.

### We have a day shift and an evening shift. What do I do?

Make two teams, each with its own hours. A lead that comes at 8 pm then goes only to the evening team.
