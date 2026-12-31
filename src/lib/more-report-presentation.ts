import { workspaceDateInputToIso } from "@/lib/date-format";
import { END_REASONS, START_LABELS } from "@/lib/first-call/rules";
import type { MoreReportKey } from "@/lib/more-report-keys";
import { firstResponseLimitText } from "@/lib/call-report-presentation";
import { formatReportValue } from "@/lib/report-format";
import { bars, figure, lines, list, n, narrowingFunnel, pipelineStages, ratio, table, type ColumnSpec, type Parts, type ReportChart, type ReportContext, type ReportFigure, type Row } from "@/lib/report-presentation";

// What the reports on tasks, forms, applications, partners, campaigns, rewards and payout disputes
// show. A number links to a list only when that list can be filtered to exactly what was counted;
// otherwise the report lists the records itself, each linked to its own page.

const count = (value: unknown) => formatReportValue(n(value), "count");
const plural = (value: unknown, one: string, many = `${one}s`) => `${count(value)} ${n(value) === 1 ? one : many}`;
const has = (rows: Row[], key: string) => rows.some((row) => row[key] !== null && row[key] !== undefined);
const linked = (shown: ReportFigure, href: string | undefined, hrefLabel: string): ReportFigure => (href ? { ...shown, href, hrefLabel } : shown);

/** Says so when a list is cut, so nobody adds up part of it. */
const cut = (rows: Row[], total: unknown, what: string) => (n(total) > rows.length ? [`The list shows ${count(rows.length)} of ${count(total)} ${what}.`] : []);
const withTeam = (rows: Row[], columns: ColumnSpec[]): ColumnSpec[] => [["person", "Person"], ...(rows.some((row) => row.team) ? [["team", "Team"] as ColumnSpec] : []), ...columns];

// ---------------------------------------------------------------------------------------------
// Task productivity
// ---------------------------------------------------------------------------------------------
const tasksHref = (owner: string, view: "open" | "overdue") => `/dashboard/tasks?${new URLSearchParams({ owner, view })}`;

function taskProductivity(report: Row, context: ReportContext): Parts {
    const totals: Row = report.totals ?? {};
    const people = list(report.people);
    const overdue = list(report.overdue);
    const withShare = (row: Row): Row => ({ ...row, onTimeShare: ratio(n(row.onTime), n(row.onTime) + n(row.late)) });
    // The tasks page takes one person, "me" or everyone, and has no team filter.
    const owner = context.teamId || context.ownerId?.includes(",") ? null : context.ownerId || "all";
    const columns: ColumnSpec[] = [
        ["created", "Added", "count", "sum"], ["done", "Done", "count", "sum"], ["onTime", "On time", "count", "sum"], ["late", "Late", "count", "sum"], ["onTimeShare", "On-time share", "rate"],
        ["medianMinutes", "Usual time to finish", "minutes"], ["openNow", "Open now", "count", "sum"], ["overdueNow", "Overdue now", "count", "sum"],
    ];
    const whole = withShare(totals);
    const rates = { onTimeShare: whole.onTimeShare, medianMinutes: totals.medianMinutes ?? null };
    const grain = report.trend?.grain ?? "day";
    return {
        figures: [
            figure("Done", totals.done, "count", n(totals.doneNoDue) ? `${count(totals.doneNoDue)} had no due date` : undefined),
            figure("Done on time", whole.onTimeShare, "rate", "Of the tasks done that had a due date"),
            figure("Added", totals.created),
            linked(figure("Open now", totals.openNow), owner ? tasksHref(owner, "open") : undefined, "Open these tasks"),
            linked(figure("Overdue now", totals.overdueNow, "count", undefined, n(totals.overdueNow) > 0 ? "bad" : undefined), owner ? tasksHref(owner, "overdue") : undefined, "Open the overdue tasks"),
        ],
        charts: lines(`Tasks added and done by ${grain}`, list(report.trend?.rows), "day", [{ key: "created", label: "Added" }, { key: "done", label: "Done" }]),
        tables: [
            table("people", "People", people.map(withShare), withTeam(people, columns), {
                link: (row) => (row.personId && n(row.openNow) ? tasksHref(row.personId, "open") : undefined),
                linkLabel: (row) => `Open ${row.person}'s open tasks`,
                totals: rates,
            }),
            table("priorities", "Priority", list(report.priorities).map(withShare), [["priority", "Priority", "code"], ...columns], { totals: rates }),
            table("overdue", "Overdue longest", overdue, [["title", "Task"], ["person", "Owner"], ["priority", "Priority", "code"], ["dueAt", "Due", "datetime"], ["overdueMinutes", "Overdue by", "minutes"]], {
                link: (row) => (row.taskId ? `/dashboard/tasks?taskId=${encodeURIComponent(row.taskId)}` : undefined),
                linkLabel: (row) => `Open ${row.title}`,
            }),
        ],
        empty: !people.length,
        method: "Added counts tasks created in the dates; Done counts tasks finished in them, whenever they were added. A task counts for its owner, whoever completed it. Open and overdue are as of now, whatever dates you choose.",
        notes: cut(overdue, totals.overdueNow, "overdue tasks"),
        definitions: [{ label: "Usual time to finish", text: "The middle value from when a task was added to when it was done: half took less, half took more." }],
    };
}

// ---------------------------------------------------------------------------------------------
// Form results
// ---------------------------------------------------------------------------------------------
const DEVICE_NAMES: Record<string, string> = { phone: "Phone", tablet: "Tablet", computer: "Computer" };

function formResults(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const forms = list(report.forms);
    const sources = list(report.sources);
    const questions = list(report.questions).map((row): Row => ({ ...row, share: ratio(n(row.answered), n(row.submissions)), kind: row.conditional ? "Only for some people" : row.required ? "Required" : "Optional" }));
    const columns: ColumnSpec[] = [
        ["submissions", "Submissions", "count", "sum"], ["alreadyLeads", "Already a lead", "count", "sum"], ["leads", "Leads", "count"], ["converted", "Leads converted", "count"], ["convertedShare", "Conversion", "rate"],
        ...(report.opportunities ? [["opportunities", "Opportunities", "count"], ["won", "Won", "count"]] as ColumnSpec[] : []),
    ];
    const withShare = (row: Row): Row => ({ ...row, convertedShare: ratio(n(row.converted), n(row.leads)) });
    const whole = withShare(totals);
    const figures = Object.fromEntries(["leads", "converted", "convertedShare", "opportunities", "won"].map((key) => [key, whole[key]]));
    const tagged = sources.filter((row) => row.tagged);
    const unknownLast = (rows: Row[], key: string) => [...rows.filter((row) => row[key]), ...rows.filter((row) => !row[key])];
    const devices = unknownLast(list(report.devices), "device").map((row): Row => ({ ...withShare(row), device: DEVICE_NAMES[row.device] ?? "Not known" }));
    const pages = unknownLast(list(report.pages), "page").map((row): Row => ({ ...withShare(row), page: row.page ?? "Not known" }));
    const known = (rows: Row[], key: string) => rows.some((row) => row[key] !== "Not known");
    return {
        figures: [
            figure("Submissions", totals.submissions),
            figure("Leads", totals.leads, "count", n(totals.alreadyLeads) ? `${plural(totals.alreadyLeads, "submission")} came from people who were already leads` : undefined),
            figure("Leads converted", whole.convertedShare, "rate", `${count(totals.converted)} of ${count(totals.leads)}`),
            ...(report.opportunities ? [figure("Opportunities", totals.opportunities, "count", `${count(totals.won)} won`)] : []),
        ],
        charts: bars("Submissions by form", forms, "form", [{ key: "submissions", label: "Submissions" }]),
        tables: [
            table("forms", "Forms", forms.map(withShare), [["form", "Form"], ...columns], {
                link: (row) => (row.live && row.formId ? `/dashboard/forms/${encodeURIComponent(row.formId)}` : undefined),
                linkLabel: (row) => `Open ${row.form}`,
                totals: figures,
            }),
            // One row that says "no tags" tells nobody anything.
            ...(tagged.length ? [table("sources", "Where people came from", sources.map(withShare), [["source", "Source"], ["medium", "Medium"], ["campaign", "Campaign"], ...columns], { totals: figures })] : []),
            ...(known(devices, "device") ? [table("devices", "Devices", devices, [["device", "Device"], ...columns], { totals: figures })] : []),
            ...(known(pages, "page") ? [table("pages", "Pages people came from", pages, [["page", "Page"], ...columns], { totals: figures })] : []),
            table("questions", "Questions", questions.filter((row) => n(row.submissions) > 0), [["form", "Form"], ["question", "Question"], ["kind", "Asked"], ["answered", "Answered", "count"], ["submissions", "Submissions", "count"], ["share", "Share answered", "rate"]]),
        ],
        empty: !forms.length,
        method: "Submissions sent in the dates, without spam. A lead who sent two forms counts once in the total. Converted and won are as of now.",
        notes: [
            ...(forms.length && !tagged.length ? ["None of these submissions came from a link with campaign (UTM) tags, so there is no breakdown by source."] : []),
            ...(forms.length && !known(devices, "device") ? ["None of these submissions has a device recorded: it is kept only for forms sent from their public page, and wasn't kept for older ones."] : []),
            "Form drop-off shows the step where people leave; the exact question isn't recorded.",
        ],
        definitions: [
            { label: "Share answered", text: "How many submissions have an answer to the question. A question added later, renamed, or asked only of some people has a lower share." },
            { label: "Pages people came from", text: "The page with the link to the form, or the page the form is embedded in. Browsers often pass on only the website. For a form embedded in your website, copy the embed code again to see the exact page." },
            { label: "Not known", text: "Forms filled in by staff, older submissions, and visits where the browser says nothing, such as a link opened from an app." },
            { label: "Source, medium and campaign", text: "The UTM tags on the link the person opened the form with." },
        ],
    };
}

// ---------------------------------------------------------------------------------------------
// Admissions funnel
// ---------------------------------------------------------------------------------------------
function admissionsFunnel(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const people = list(report.people);
    const waiting = list(report.waiting);
    const stages = list(report.stages);
    const { steps } = narrowingFunnel(pipelineStages(stages.map((row) => ({ stage: row.stage, count: row.now, isWon: row.isWon, isLost: row.isLost, reached: row.reached }))));
    const funnel: ReportChart[] = steps.length > 1 && steps[0].reached
        ? [{ kind: "funnel", title: "Applications that reached each stage", type: "count", series: [{ key: "reached", label: "Reached this stage" }], rows: steps.map((step) => ({ label: step.stage, reached: step.reached })) }]
        : [];
    const withShare = (row: Row): Row => ({ ...row, enrolledShare: ratio(n(row.enrolled), n(row.started)) });
    const columns: ColumnSpec[] = [
        ["started", "Started", "count", "sum"], ["open", "Open", "count", "sum"], ["enrolled", "Enrolled", "count", "sum"], ["closed", "Closed, not enrolled", "count", "sum"], ["enrolledShare", "Enrolled share", "rate"], ["medianDaysToEnrol", "Usual time to enrol", "days"],
    ];
    const whole = withShare(totals);
    const rates = { enrolledShare: whole.enrolledShare, medianDaysToEnrol: totals.medianDaysToEnrol ?? null };
    const group = (key: string, title: string, rows: Row[], first: ColumnSpec[]) => table(key, title, rows.map(withShare), [...first, ...columns], { totals: rates });
    const intakes = list(report.intakes);
    return {
        figures: [
            figure("Applications started", totals.started),
            figure("Open", totals.open),
            figure("Enrolled", totals.enrolled, "count", whole.enrolledShare === null ? undefined : `${formatReportValue(whole.enrolledShare, "rate")} of those started`),
            figure("Waiting for documents", totals.documentsWaiting, "count", "Open, with a required document not yet verified"),
            ...(totals.overStageLimit !== null && totals.overStageLimit !== undefined ? [figure("Over the stage's time limit", totals.overStageLimit, "count", undefined, n(totals.overStageLimit) > 0 ? "bad" : undefined)] : []),
        ],
        charts: funnel,
        tables: [
            table("stages", "Stages", stages.map((row): Row => ({ ...row, reachedShare: ratio(n(row.reached), n(totals.started)) })), [["stage", "Stage"], ["reached", "Reached", "count"], ["reachedShare", "Share of all", "rate"], ["now", "There now", "count", "sum"]]),
            group("programs", "Programs", list(report.programs), [["program", "Program"]]),
            ...(intakes.some((row) => row.intake !== "No intake chosen") ? [group("intakes", "Intakes", intakes, [["program", "Program"], ["intake", "Intake"]])] : []),
            table("people", "People", people.map(withShare), withTeam(people, columns), { totals: rates }),
            ...(Array.isArray(report.sources) ? [group("sources", "Lead sources", list(report.sources), [["source", "Source"]])] : []),
            table("documents", "Required documents", list(report.documents), [["document", "Document"], ["applications", "Open applications", "count"], ["waiting", "Not verified", "count"], ["missing", "Not uploaded", "count", "sum"], ["toCheck", "To check", "count", "sum"], ["rejected", "Rejected", "count", "sum"], ["expired", "Expired", "count", "sum"], ["verified", "Verified", "count", "sum"]]),
            table("waiting", "Longest in the same stage", waiting, [
                ["number", "Application"], ...(has(waiting, "applicant") ? [["applicant", "Applicant"] as ColumnSpec] : []), ["program", "Program"], ["stage", "Stage"], ["person", "Owner"], ["days", "In this stage", "days"],
                ...(has(waiting, "limitDays") ? [["limitDays", "Stage limit", "days"] as ColumnSpec] : []),
            ], { link: (row) => (row.applicationId ? `/dashboard/applications/${encodeURIComponent(row.applicationId)}` : undefined), linkLabel: (row) => `Open application ${row.number}` }),
        ],
        empty: !n(totals.started),
        method: "Applications started in the dates, and where they are now. Reached counts an application at every stage up to the furthest one it got to, even if it moved back or was closed later.",
        notes: [
            ...cut(waiting, totals.open, "open applications"),
            "Offers, fees and decisions aren't recorded in the CRM yet, so this report has no figures for them.",
        ],
        definitions: [
            { label: "Enrolled", text: "In a stage marked as won." },
            { label: "Usual time to enrol", text: "The middle value from the day an application was started to the day it first reached a won stage." },
        ],
    };
}

// ---------------------------------------------------------------------------------------------
// Partner performance
// ---------------------------------------------------------------------------------------------
function partnerLeadsHref(partnerId: string, context: ReportContext) {
    const [from, to] = [workspaceDateInputToIso(context.from), workspaceDateInputToIso(context.to)];
    const conditions = [
        { field: "ownerId", operator: "equals", value: partnerId },
        ...(from ? [{ field: "createdAt", operator: "gte", value: from }] : []),
        ...(to ? [{ field: "createdAt", operator: "lte", value: new Date(new Date(to).getTime() + 86_400_000 - 1).toISOString() }] : []),
    ];
    return `/dashboard/leads?filters=${encodeURIComponent(JSON.stringify([{ logic: "AND", conditions }]))}`;
}

function partnerPerformance(report: Row, context: ReportContext): Parts {
    const totals: Row = report.totals ?? {};
    const withShare = (row: Row): Row => ({ ...row, conversion: ratio(n(row.convertedLeads), n(row.leads)) });
    const partners = list(report.partners).map(withShare);
    const organisations = list(report.organisations).map(withShare);
    const whole = withShare(totals);
    const deals = !!report.opportunities;
    const columns: ColumnSpec[] = [
        ["leads", "New leads", "count", "sum"],
        ...(deals ? [["convertedLeads", "Leads won", "count", "sum"], ["conversion", "Conversion", "rate"], ["opportunities", "New opportunities", "count", "sum"], ["won", "Won", "count", "sum"], ["lost", "Lost", "count", "sum"], ["wonValue", "Won value", "money", "sum"], ["openNow", "Open now", "count", "sum"]] as ColumnSpec[] : []),
        ["firstResponseMinutes", "Average first response", "minutes"], ["late", "Late first responses", "count", "sum"],
        ...(report.money ? [["commission", "Commission", "money", "sum"], ["paid", "Paid out", "money", "sum"], ["toPay", "Still to pay", "money", "sum"]] as ColumnSpec[] : []),
    ];
    const rates = { conversion: whole.conversion, firstResponseMinutes: totals.firstResponseMinutes ?? null };
    return {
        figures: [
            figure("Partners with new leads", totals.withLeads, "count", `Of ${plural(totals.partners, "partner")}`),
            figure("New leads", totals.leads),
            ...(deals ? [figure("Conversion", whole.conversion, "rate", "New leads with a won opportunity by now"), figure("Won value", totals.wonValue, "money", plural(totals.won, "opportunity", "opportunities"))] : []),
            ...(report.money ? [figure("Commission", totals.commission, "money")] : []),
        ],
        charts: bars("New leads by partner", partners, "partner", [{ key: "leads", label: "New leads" }]),
        tables: [
            table("partners", "Partners", partners, [["partner", "Partner"], ...(has(partners, "organisation") ? [["organisation", "Organisation"] as ColumnSpec] : []), ["status", "Status", "code"], ...columns], {
                link: (row) => (row.partnerId && n(row.leads) ? partnerLeadsHref(row.partnerId, context) : undefined),
                linkLabel: (row) => `Open ${row.partner}'s new leads`,
                totals: rates,
            }),
            table("organisations", "Partner organisations", organisations, [["organisation", "Organisation"], ["partners", "Logins", "count", "sum"], ...columns]),
        ],
        empty: !partners.length,
        method: `Leads and opportunities the partner owns now.${deals ? " New ones count by the day they were created, won and lost by the day they closed." : ""}${report.money ? " Commission counts by the day it was earned, after corrections, and payouts by the day they were made up." : ""}`,
        notes: [
            "The CRM doesn't record which partner first brought a lead. A lead moved to someone else no longer counts for the partner.",
...(report.firstResponse ? [firstResponseLimitText(report)] : []),
        ],
        definitions: deals ? [{ label: "Conversion", text: "Of the partner's leads created in the dates, the share that has a won opportunity by now." }] : [],
    };
}

// ---------------------------------------------------------------------------------------------
// Opportunities influenced by campaigns
// ---------------------------------------------------------------------------------------------
function campaignInfluence(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const campaigns = list(report.campaigns);
    const people = list(report.people);
    const records = list(report.records);
    const columns: ColumnSpec[] = [
        ["opportunities", "Opportunities", "count"], ["createdAfter", "Created after the message", "count"], ["clicked", "Clicked a link", "count"], ["open", "Open", "count"], ["won", "Won", "count"], ["lost", "Lost", "count"], ["openValue", "Open value", "money"], ["wonValue", "Won value", "money"],
    ];
    return {
        figures: [
            figure("Influenced opportunities", totals.opportunities, "count", `Of ${count(totals.allOpportunities)} in these dates`),
            figure("Share influenced", ratio(n(totals.opportunities), n(totals.allOpportunities)), "rate"),
            figure("Created after a message", totals.createdAfter, "count", "The others were already open"),
            figure("Won", totals.won, "count", totals.wonValue ? formatReportValue(totals.wonValue, "money") : undefined),
            figure("Clicked a link", totals.clicked),
        ],
        charts: bars("Influenced opportunities by campaign", campaigns, "name", [{ key: "opportunities", label: "Opportunities" }]),
        tables: [
            table("campaigns", "Campaigns", campaigns, [["name", "Campaign"], ["channel", "Channel", "code"], ...columns], {
                link: (row) => (row.campaignId ? `/dashboard/${row.engine === "COMM_V1" ? "communications" : "marketing"}/campaigns/${encodeURIComponent(row.campaignId)}` : undefined),
                linkLabel: (row) => `Open ${row.name}`,
            }),
            table("people", "Opportunity owners", people, withTeam(people, columns), { totals: Object.fromEntries(columns.map(([key]) => [key, totals[key]])) }),
            table("records", "Largest influenced opportunities", records, [["title", "Opportunity"], ["person", "Owner"], ["result", "Result"], ["amount", "Value", "money"], ["campaigns", "Campaigns", "count"], ["clicked", "Clicked a link", "yesno"], ["createdAt", "Created", "date"], ["closedAt", "Closed", "date"]], {
                link: (row) => (row.opportunityId ? `/dashboard/opportunities/${encodeURIComponent(row.opportunityId)}` : undefined),
                linkLabel: (row) => `Open ${row.title}`,
            }),
        ],
        empty: !n(totals.opportunities),
        method: `An opportunity counts when a campaign message was sent to its lead before it closed, and at most ${plural(report.influenceDays, "day")} before it was created. Closed opportunities count by the day they closed, open ones by the day they were created.`,
        notes: [
            "Influenced means the campaign reached them, not that it caused the opportunity.",
            `A message counts up to ${plural(report.influenceDays, "day")} before the opportunity was created. Admins can change this in Settings › Lead statuses.`,
            ...(campaigns.length > 1 ? ["An opportunity reached by several campaigns counts for each of them, so the campaigns add up to more than the total."] : []),
            ...cut(records, totals.opportunities, "opportunities"),
        ],
    };
}

// ---------------------------------------------------------------------------------------------
// Points and rewards
// ---------------------------------------------------------------------------------------------
function gamificationActivity(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const people = list(report.people);
    const rules = list(report.rules);
    const unused = rules.filter((row) => row.on && !n(row.awards)).length;
    const adjusted = people.some((row) => n(row.adjusted) !== 0);
    return {
        figures: [
            figure("Points earned", totals.earned),
            figure("People who earned points", totals.earners),
            figure("Points spent on rewards", totals.spent, "count", n(totals.waiting) ? `${plural(totals.waiting, "request")} waiting` : undefined),
            figure("Badges earned", totals.badges),
            figure("Points not spent yet", totals.balance, "count", "Everyone's balance now"),
        ],
        charts: lines(`Points earned by ${report.trend?.grain ?? "day"}`, list(report.trend?.rows), "day", [{ key: "earned", label: "Points earned" }]),
        tables: [
            table("people", "People", people, withTeam(people, [
                ["earned", "Points earned", "count", "sum"], ["awards", "Times earned", "count", "sum"], ...(adjusted ? [["adjusted", "Given by hand", "signed", "sum"] as ColumnSpec] : []), ["spent", "Spent", "count", "sum"], ["badges", "Badges", "count", "sum"], ["balance", "Balance now", "count", "sum"], ["lastEarnedAt", "Last earned", "date"],
            ])),
            table("rules", "What points were given for", rules, [["rule", "Rule"], ["on", "Switched on", "yesno"], ["awards", "Times given", "count", "sum"], ["points", "Points", "count", "sum"], ["people", "People", "count"]]),
            table("badges", "Badges", list(report.badges), [["badge", "Badge"], ["earned", "Times earned", "count", "sum"], ["people", "People", "count"]]),
            table("rewards", "Rewards asked for", list(report.rewards), [["reward", "Reward"], ["requests", "Requests", "count", "sum"], ["waiting", "Waiting", "count", "sum"], ["given", "Given", "count", "sum"], ["declined", "Declined", "count", "sum"], ["points", "Points", "count", "sum"], ...(report.money && has(list(report.rewards), "value") ? [["value", "Value given", "money", "sum"] as ColumnSpec] : [])]),
        ],
        empty: !people.length && !rules.some((row) => n(row.awards) > 0),
        method: "Points, badges and reward requests in the dates. Balance and last earned are as of now. Points returned for a declined reward are taken off what was spent.",
        notes: unused ? [`${plural(unused, "rule is", "rules are")} switched on but gave no points in these dates.`] : [],
    };
}

// ---------------------------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------------------------
function targets(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const people = list(report.people);
    const link = {
        link: (row: Row) => (row.targetId ? `/dashboard/targets/${encodeURIComponent(row.targetId)}?${new URLSearchParams({ period: row.periodType, start: row.periodStart })}` : undefined),
        linkLabel: (row: Row) => `Open ${row.target}, ${row.period}`,
    };
    const result: ColumnSpec[] = [["period", "Week or month"], ["value", "Result", "decimal"], ["goal", "Number to reach", "decimal"], ["share", "Share reached", "rate"], ["state", "State"]];
    return {
        figures: [
            figure("Targets", totals.targets),
            figure("Results of people", totals.results, "count", `${plural(totals.people, "person", "people")} with a number`),
            figure("Reached", totals.reached),
            figure("Share reached", ratio(totals.reached, totals.results), "rate"),
            ...(n(totals.teams) ? [figure("Team results reached", totals.teamsReached, "count", `Of ${count(totals.teams)}`)] : []),
        ],
        charts: bars("Targets reached by person", list(report.byPerson), "person", [{ key: "reached", label: "Reached" }]),
        tables: [
            table("targets", "Targets", list(report.targets), [["target", "Target"], ["period", "Week or month"], ["reached", "People who reached it", "count"], ["people", "People with a number", "count"], ["reachedShare", "Share of people", "rate"], ["state", "State"]], link),
            table("people", "People", people, withTeam(people, [["target", "Target"], ...result]), link),
            table("teams", "Teams", list(report.teams), [["team", "Team"], ["target", "Target"], ...result], link),
        ],
        empty: !people.length && !list(report.teams).length,
        method: "Every week and month that shares a day with the dates, counted whole. A running one is counted every few minutes; a closed one keeps the result it had when it closed.",
        notes: report.cut ? ["There are more results than this report can show. Choose shorter dates, a person or a team."] : [],
        definitions: [{ label: "Share reached", text: "The result as a share of the number to reach, rounded down: 99.6% is not yet 100%." }],
    };
}

// ---------------------------------------------------------------------------------------------
// Why opportunities are won or lost
// ---------------------------------------------------------------------------------------------
const NO_REASON = "No reason chosen";

function closeReasons(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const named = (value: unknown) => list(value).map((row): Row => ({ ...row, reason: row.reason ?? NO_REASON }));
    const [lost, won, records] = [named(report.lost), named(report.won), named(report.records)];
    const people = list(report.people).map((row): Row => ({ ...row, winRate: ratio(n(row.won), n(row.won) + n(row.lost)) }));
    const closed = n(totals.won) + n(totals.lost);
    const without = n(totals.wonWithout) + n(totals.lostWithout);
    const reasons: ColumnSpec[] = [["reason", "Reason"], ["opportunities", "Opportunities", "count", "sum"], ["share", "Share", "rate"], ["value", "Value", "money", "sum"]];
    const top = lost.find((row) => row.reason !== NO_REASON);
    const winRate = ratio(n(totals.won), closed);
    return {
        figures: [
            figure("Lost", totals.lost, "count", totals.lostValue ? formatReportValue(totals.lostValue, "money") : undefined),
            figure("Most common reason lost", top?.reason, "text", top ? plural(top.opportunities, "opportunity", "opportunities") : undefined),
            figure("Won", totals.won, "count", totals.wonValue ? formatReportValue(totals.wonValue, "money") : undefined),
            figure("Win rate", winRate, "rate", "Of the opportunities that closed"),
            figure("Closed without a reason", ratio(without, closed), "rate", without ? plural(without, "opportunity", "opportunities") : undefined),
        ],
        charts: [
            ...bars("Reasons lost", lost, "reason", [{ key: "opportunities", label: "Opportunities" }]),
            ...bars("Reasons won", won, "reason", [{ key: "opportunities", label: "Opportunities" }]),
        ],
        tables: [
            table("lost", "Reasons lost", lost, reasons, { totals: { share: null } }),
            table("won", "Reasons won", won, reasons, { totals: { share: null } }),
            ...(people.length ? [table("people", "Opportunity owners", people, withTeam(people, [
                ["lost", "Lost", "count", "sum"], ["won", "Won", "count", "sum"], ["winRate", "Win rate", "rate"], ["usualLoss", "Most common reason lost"], ["lostWithout", "Lost without a reason", "count", "sum"],
            ]), { totals: { winRate } })] : []),
            table("records", "Closed most recently", records, [
                ["title", "Opportunity"], ...(has(records, "person") ? [["person", "Owner"] as ColumnSpec] : []), ["type", "Type"], ["stage", "Stage"], ["result", "Result"], ["reason", "Reason"], ["amount", "Value", "money"], ["closedAt", "Closed", "date"],
            ], {
                link: (row) => (row.opportunityId ? `/dashboard/opportunities/${encodeURIComponent(row.opportunityId)}` : undefined),
                linkLabel: (row) => `Open ${row.title}`,
            }),
        ],
        empty: !closed,
        method: "Opportunities closed in the dates, by the reason chosen when they moved to the stage they are in now.",
        notes: [
            ...(without ? [`${plural(without, "opportunity has", "opportunities have")} no reason from the list. Admins add the reasons to choose from in the opportunity type's stages.`] : []),
            ...cut(records, closed, "opportunities"),
        ],
        definitions: [{ label: "Win rate", text: "Won opportunities out of all that closed in the dates." }],
    };
}

// ---------------------------------------------------------------------------------------------
// Payout disputes
// ---------------------------------------------------------------------------------------------
function payoutDisputes(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const open = list(report.openDisputes);
    const held = list(report.held);
    const partners = list(report.partners);
    const people = list(report.people);
    const queue = (tab: string) => (report.admin ? `/dashboard/payouts?tab=${tab}` : undefined);
    const decided: ColumnSpec[] = [["resolved", "Resolved", "count", "sum"], ["dismissed", "Dismissed", "count", "sum"], ["medianDays", "Usual time to decide", "days"]];
    const usual = { medianDays: totals.medianDays ?? null };
    return {
        figures: [
            figure("Disputes raised", totals.raised, "count", n(totals.raised) ? `${count(totals.resolved)} resolved, ${count(totals.dismissed)} dismissed` : undefined),
            figure("Usual time to decide", totals.medianDays, "days"),
            linked(figure("Open now", totals.openNow, "count", n(totals.openNow) ? `${formatReportValue(totals.openValue, "money")} in payouts` : undefined), n(totals.openNow) ? queue("disputes") : undefined, "Open the disputes"),
            linked(figure("Payouts on hold now", totals.heldNow, "count", n(totals.heldNow) ? formatReportValue(totals.heldValue, "money") : undefined), n(totals.heldNow) ? queue("on-hold") : undefined, "Open the payouts on hold"),
        ],
        charts: bars("Disputes by partner", partners, "partner", [{ key: "raised", label: "Raised" }]),
        tables: [
            table("open", "Open disputes, oldest first", open, [["partner", "Partner"], ["cycle", "Cycle"], ["amount", "Payout", "money"], ["payoutStatus", "Payout status", "code"], ["reason", "What the partner wrote"], ["raisedAt", "Raised", "date"], ["days", "Waiting", "days"]]),
            table("partners", "Partners", partners, [["partner", "Partner"], ["raised", "Raised", "count", "sum"], ["open", "Still open", "count", "sum"], ...decided], { totals: usual }),
            table("people", "Who decided", people, [["person", "Person"], ...decided]),
            table("held", "Payouts on hold", held, [["partner", "Partner"], ["cycle", "Cycle"], ["amount", "Payout", "money"], ["reason", "Reason"], ["heldBy", "Held by"], ["heldAt", "Since", "date"], ["days", "On hold for", "days"]]),
        ],
        empty: !n(totals.raised) && !open.length && !held.length,
        method: "Disputes raised in the dates, and what was decided about them. Open disputes and payouts on hold are as of now, whatever dates you choose.",
        notes: [
            ...cut(open, totals.openNow, "open disputes"),
            ...cut(held, totals.heldNow, "payouts on hold"),
            ...(n(totals.raised) ? ["Partners describe a dispute in their own words, so disputes can't be grouped by reason."] : []),
        ],
        definitions: [{ label: "Usual time to decide", text: "The middle value from when a dispute was raised to when it was resolved or dismissed." }],
    };
}

// ---------------------------------------------------------------------------------------------
// Lead sources
// ---------------------------------------------------------------------------------------------
const WAY_NAMES: Record<string, string> = {
    META: "Facebook and Instagram", GOOGLE_ADS: "Google Ads", AGENCY: "Agencies", FORM: "Forms", PORTAL: "Portals", WHATSAPP: "WhatsApp", VOICE_BOT: "Calls", AI_APP: "AI apps", APP: "Connected apps", API: "API", WEBHOOK: "Incoming webhook",
};

function leadSources(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const each = (row: Row): Row => ({ ...row, ...(row.spend === null || row.spend === undefined ? {} : { perLead: ratio(n(row.spend), n(row.newLeads)), perOpportunity: ratio(n(row.spend), n(row.opportunities)), perWon: ratio(n(row.spend), n(row.won)) }) });
    const rows = list(report.sources), sources = rows.map(each);
    const campaigns = list(report.campaigns).map(each), ways = list(report.ways).map((row): Row => ({ ...row, way: WAY_NAMES[row.way] ?? row.way }));
    // Only what has a cost counts in "cost per", or free leads would make the others look cheap.
    const paid = rows.filter((row) => row.spend !== null && row.spend !== undefined), add = (key: string) => paid.reduce((all, row) => all + n(row[key]), 0);
    const whole = paid.length ? each({ spend: totals.spend, newLeads: add("newLeads"), opportunities: add("opportunities"), won: add("won") }) : {};
    const hint = paid.length < rows.length ? "Of the sources that have costs" : undefined;
    const spends = (list: Row[]) => has(list, "spend"), costs = (list: Row[]): ColumnSpec[] => (spends(list) ? [["spend", "Cost", "money"], ["perLead", "Per new lead", "money"], ...(deals ? [["perOpportunity", "Per opportunity", "money"], ["perWon", "Per enrolment", "money"]] as ColumnSpec[] : [])] : []);
    const cameIn: ColumnSpec[] = [["received", "Received", "count", "sum"], ["newLeads", "New", "count", "sum"], ["again", "Already leads", "count", "sum"], ["refused", "Refused", "count", "sum"]];
    const deals = report.opportunities !== false;
    const became: ColumnSpec[] = !deals ? [] : [["opportunities", "Opportunities", "count"], ["won", "Enrolled", "count"], ...(has(rows, "wonValue") ? [["wonValue", "Won value", "money"] as ColumnSpec] : [])];
    const wholeRow = { opportunities: totals.opportunities, won: totals.won, wonValue: totals.wonValue ?? null, spend: totals.spend ?? null, perLead: whole.perLead ?? null, perOpportunity: whole.perOpportunity ?? null, perWon: whole.perWon ?? null };
    const grain = report.trend?.grain ?? "day";
    const twice = sources.reduce((all, row) => all + n(row.opportunities), 0) > n(totals.opportunities);
    return {
        figures: [
            figure("New leads", totals.newLeads, "count", `${count(totals.received)} received, ${count(totals.again)} already leads`),
            ...(deals ? [figure("Opportunities", totals.opportunities), figure("Enrolled", totals.won, "count", totals.wonValue ? formatReportValue(totals.wonValue, "money") : undefined)] : []),
            ...(paid.length ? [figure("Cost", totals.spend, "money"), figure("Cost per new lead", whole.perLead, "money", hint), ...(deals ? [figure("Cost per enrolment", whole.perWon, "money", hint)] : [])] : [figure("Refused", totals.refused)]),
        ],
        charts: [
            ...bars("New leads by source", rows, "source", [{ key: "newLeads", label: "New leads" }]),
            ...lines(`Received and new leads by ${grain}, every way in`, list(report.trend?.rows), "day", [{ key: "received", label: "Received" }, { key: "newLeads", label: "New leads" }]),
        ],
        tables: [
            table("sources", "Sources", sources, [["source", "Source"], ...(rows.some((row) => row.state !== "On") ? [["state", "State"] as ColumnSpec] : []), ...cameIn, ...became, ...costs(rows)], {
                link: (row) => (row.sourceId ? `/dashboard/settings/integrations/lead-sources/${encodeURIComponent(row.sourceId)}` : undefined),
                linkLabel: (row) => `Open ${row.source}`,
                totals: wholeRow,
            }),
            ...(campaigns.length ? [table("campaigns", "Campaigns", campaigns, [["campaign", "Campaign"], ["source", "Source"], ["newLeads", "New", "count"], ["again", "Already leads", "count"], ...became.slice(0, 2), ...(has(campaigns, "clicks") ? [["clicks", "Clicks", "count"] as ColumnSpec] : []), ...costs(campaigns).filter(([key]) => key !== "perOpportunity")])] : []),
            table("ways", "Every way in", ways, [["way", "Came in by"], ...cameIn], { emptyText: "Nothing came in during these dates." }),
        ],
        empty: !rows.length && !ways.length,
        method: `Received counts what each source sent in the dates; test leads and leads in the recycle bin are left out.${deals ? " Opportunities are those of a source's new leads, and those the source made itself. Enrolled means the opportunity is won now." : ""}`,
        notes: [
            ...cut(campaigns, report.campaignCount, "campaigns"),
            ...(n(totals.refused) ? [`${plural(totals.refused, "lead was", "leads were")} refused. Each source's Leads tab says why.`] : []),
            ...(n(totals.waiting) ? [`${plural(totals.waiting, "lead")} not in the CRM yet. They are tried again by themselves.`] : []),
            ...(twice ? ["An opportunity that two sources had a part in counts for both of them, and once in the total."] : []),
            ...(report.stagesHidden ? ["Your role can't see the stage of some opportunities, so those aren't counted as enrolled."] : []),
            ...(rows.length && !paid.length ? ["No costs yet. Add them on a source's Costs tab to see what a lead and an enrolment cost."] : []),
        ],
        definitions: [
            { label: "Already leads", text: "The person was in the CRM before. The first source keeps the credit, and the lead isn't new for this one." },
            ...(paid.length ? [{ label: "Cost", text: "What the ad account says, what was typed in, and the price per new lead. A cost for several days is spread evenly over them, up to today." }] : []),
        ],
    };
}

// ---------------------------------------------------------------------------------------------
// First calls
// ---------------------------------------------------------------------------------------------
const NTH = (call: number) => `${call}${call === 1 ? "st" : call === 2 ? "nd" : call === 3 ? "rd" : "th"} call`;

function firstCalls(report: Row): Parts {
    const totals: Row = report.totals ?? {}, booked: Row = report.booked ?? {};
    const each = (row: Row): Row => ({ ...row, quickShare: ratio(n(row.quick), n(row.came)), reachedShare: ratio(n(row.reached), n(row.came)) });
    const whole = each(totals), rates = { quickShare: whole.quickShare, reachedShare: whole.reachedShare, callMinutes: totals.callMinutes ?? null, reachMinutes: totals.reachMinutes ?? null };
    const columns: ColumnSpec[] = [["came", "First calls", "count", "sum"], ["quickShare", "Called within 5 min", "rate"], ["callMinutes", "Usual time to the call", "minutes"], ["reached", "Reached", "count", "sum"], ["reachedShare", "Reached share", "rate"], ["reachMinutes", "Usual time to reach", "minutes"]];
    const took = (row: Row): Row => ({ ...row, takenShare: ratio(n(row.taken), n(row.asked)) }), kept = (row: Row): Row => ({ ...row, keptShare: ratio(n(row.kept), n(row.kept) + n(row.missed)) });
    const people = list(report.people).map(took), bookings = list(report.bookings).map(kept), tries = list(report.tries).map((row): Row => ({ ...row, call: NTH(n(row.call)), share: ratio(n(row.reached), n(totals.reached)) }));
    const starts = list(report.starts).map((row): Row => ({ ...each(row), start: START_LABELS[row.start as keyof typeof START_LABELS] ?? row.start }));
    const ends = list(report.ends).map((row): Row => ({ ...row, reason: END_REASONS[row.reason as keyof typeof END_REASONS] ?? row.reason, share: ratio(n(row.count), n(totals.came) - n(totals.open)) }));
    const add = (rows: Row[], key: string) => rows.reduce((all, row) => all + n(row[key]), 0), grain = report.trend?.grain ?? "day";
    return {
        figures: [
            linked(figure("First calls", totals.came, "count", n(totals.open) ? `${count(totals.open)} not finished yet` : undefined), n(totals.open) ? "/dashboard/call-center/new-leads" : undefined, "Open New leads"),
            figure("Called within 5 minutes", whole.quickShare, "rate", `${count(totals.quick)} of ${count(totals.came)}`),
            figure("Usual time to the call", totals.callMinutes, "minutes"),
            figure("Reached", whole.reachedShare, "rate", `${count(totals.reached)} of ${count(totals.came)}`),
            figure("Usual time to reach", totals.reachMinutes, "minutes"),
            ...(n(booked.booked) ? [figure("Booked calls kept", kept(booked).keptShare, "rate", `${count(booked.kept)} kept, ${count(booked.missed)} missed`)] : []),
        ],
        charts: [
            ...lines(`First calls and leads reached by ${grain}`, list(report.trend?.rows), "day", [{ key: "came", label: "First calls" }, { key: "reached", label: "Reached" }]),
            ...bars("Reached on which call", tries, "call", [{ key: "reached", label: "Reached" }]),
        ],
        tables: [
            table("people", "People", people, withTeam(people, [["asked", "Asked", "count", "sum"], ["taken", "Took it", "count", "sum"], ["takenShare", "Share taken", "rate"], ["declined", "Not now", "count", "sum"], ["missed", "Didn't answer", "count", "sum"], ["answerMinutes", "Usual time to accept", "minutes"], ["reached", "Reached", "count", "sum"]]), {
                totals: { takenShare: ratio(add(people, "taken"), add(people, "asked")), answerMinutes: null }, emptyText: "Nobody was asked during these dates.",
            }),
            table("rules", "Rules", list(report.rules).map(each), [["rule", "Rule"], ...columns], { totals: rates }),
            table("starts", "What started it", starts, [["start", "Started by"], ...columns], { totals: rates }),
            table("ends", "How they ended", ends, [["reason", "Ended"], ["count", "First calls", "count", "sum"], ["share", "Share", "rate"]]),
            ...(tries.length ? [table("tries", "Reached on which call", tries, [["call", "Call"], ["reached", "Reached", "count", "sum"], ["share", "Share", "rate"]])] : []),
            ...(bookings.length ? [table("bookings", "Booked calls", bookings, withTeam(bookings, [["booked", "Booked", "count", "sum"], ["kept", "Kept", "count", "sum"], ["missed", "Missed", "count", "sum"], ["keptShare", "Share kept", "rate"], ["cancelled", "Cancelled", "count", "sum"], ["coming", "Still to come", "count", "sum"], ["noResult", "No result yet", "count", "sum"]]), { totals: { keptShare: kept(booked).keptShare } })] : []),
        ],
        empty: !n(totals.came) && !people.length && !bookings.length,
        method: "First calls that began in the dates, for leads you can open. A person is counted when they were asked in the dates, a booked call by the day it was for.",
        notes: [
            ...(n(totals.open) ? [`${plural(totals.open, "first call is", "first calls are")} not finished, so the share reached can still go up.`] : []),
            ...(n(booked.noResult) ? [`${plural(booked.noResult, "booked call is", "booked calls are")} over without a result. Say on the Bookings page whether it took place.`] : []),
            "First calls are kept for 400 days after they end.",
        ],
        definitions: [
            { label: "Usual time to the call", text: "The middle value from when the lead could be called to when somebody took the call. A lead that came in at night counts from the start of working time." },
            { label: "Usual time to reach", text: "The same, to when somebody spoke to them. The time between two tries counts, also when it is a night." },
            { label: "Asked", text: "How often the person was asked and it was up to them. When somebody else was faster, or the lead was reached another way, it isn't counted." },
        ],
    };
}

export const MORE_PRESENTATIONS: Record<MoreReportKey, (report: Row, context: ReportContext) => Parts> = {
    task_productivity: taskProductivity,
    form_results: formResults,
    admissions_funnel: admissionsFunnel,
    lead_sources: leadSources,
    first_calls: firstCalls,
    partner_performance: partnerPerformance,
    campaign_influence: campaignInfluence,
    gamification_activity: gamificationActivity,
    targets,
    close_reasons: closeReasons,
    payout_disputes: payoutDisputes,
};
