import type { MoreReportKey } from "../../src/lib/more-report-keys";

// Hand-written responses for the reports in src/lib/server/reports/more.
const at = "2026-12-20T08:30:00.000Z";
const person = { personId: "user-1", person: "Asha", team: "North" };
export const MORE_REPORT_SAMPLES: Record<MoreReportKey, any> = {
  task_productivity: {
    totals: { created: 5, done: 4, onTime: 2, late: 1, doneNoDue: 1, medianMinutes: 90, openNow: 3, overdueNow: 60 },
    people: [{ ...person, created: 5, done: 4, onTime: 2, late: 1, medianMinutes: 90, openNow: 3, overdueNow: 60 }],
    priorities: [{ priority: "HIGH", created: 5, done: 4, onTime: 2, late: 1, medianMinutes: 90, openNow: 3, overdueNow: 60 }],
    overdue: [{ taskId: "task-1", title: "Call back", ...person, priority: "HIGH", dueAt: at, overdueMinutes: 600 }],
    trend: { grain: "day", rows: [{ day: "2026-12-20", created: 5, done: 4 }] },
  },
  form_results: {
    opportunities: true, totals: { submissions: 4, alreadyLeads: 1, leads: 3, converted: 1, opportunities: 1, won: 1 },
    forms: [{ formId: "form-1", form: "Enquiry", live: true, submissions: 4, alreadyLeads: 1, leads: 3, converted: 1, opportunities: 1, won: 1 }],
    sources: [{ tagged: false, source: "No campaign tags on the link", medium: null, campaign: null, submissions: 4, alreadyLeads: 1, leads: 3, converted: 1, opportunities: 1, won: 1 }],
    devices: [{ device: null, submissions: 3, alreadyLeads: 1, leads: 2, converted: 1, opportunities: 1, won: 1 }, { device: "phone", submissions: 1, alreadyLeads: 0, leads: 1, converted: 0, opportunities: 0, won: 0 }],
    pages: [{ page: "example.com/mba", submissions: 1, alreadyLeads: 0, leads: 1, converted: 0, opportunities: 0, won: 0 }, { page: null, submissions: 3, alreadyLeads: 1, leads: 2, converted: 1, opportunities: 1, won: 1 }],
    questions: [{ formId: "form-1", form: "Enquiry", question: "City", required: true, conditional: false, submissions: 4, answered: 3 }],
  },
  admissions_funnel: {
    totals: { started: 4, open: 60, enrolled: 1, closed: 1, medianDaysToEnrol: 12, documentsWaiting: 2, overStageLimit: null },
    stages: [{ stage: "Applied", order: 1, isWon: false, isLost: false, now: 2, reached: 4 }, { stage: "Enrolled", order: 2, isWon: true, isLost: false, now: 1, reached: 1 }],
    programs: [{ program: "BBA", started: 4, open: 2, enrolled: 1, closed: 1, medianDaysToEnrol: 12 }],
    intakes: [{ program: "BBA", intake: "No intake chosen", started: 4, open: 2, enrolled: 1, closed: 1, medianDaysToEnrol: 12 }],
    people: [{ ...person, started: 4, open: 2, enrolled: 1, closed: 1, medianDaysToEnrol: 12 }], sources: null,
    documents: [{ document: "Marksheet", applications: 2, waiting: 2, missing: 1, toCheck: 1, rejected: 0, expired: 0, verified: 0 }],
    waiting: [{ applicationId: "app-1", number: "A-1", applicant: null, program: "BBA", stage: "Applied", ...person, days: 9, limitDays: null }],
  },
  lead_sources: {
    opportunities: true,
    totals: { received: 12, newLeads: 8, again: 3, refused: 1, waiting: 0, opportunities: 4, won: 1, wonValue: 500, spend: 100 },
    sources: [
      { sourceId: "source-1", source: "MBA on Instagram", state: "On", received: 7, newLeads: 5, again: 2, refused: 0, waiting: 0, opportunities: 3, won: 1, wonValue: 500, spend: 100 },
      { sourceId: "source-2", source: "Demo Agency", state: "On", received: 5, newLeads: 3, again: 1, refused: 1, waiting: 0, opportunities: 1, won: 0, wonValue: null, spend: null },
    ],
    campaigns: [{ campaign: "MBA July", source: "MBA on Instagram", received: 7, newLeads: 5, again: 2, refused: 0, waiting: 0, opportunities: 3, won: 1, wonValue: 500, spend: 100, clicks: 40 }], campaignCount: 1,
    ways: [{ way: "META", received: 7, newLeads: 5, again: 2, refused: 0, waiting: 0 }, { way: "AGENCY", received: 5, newLeads: 3, again: 1, refused: 1, waiting: 0 }],
    trend: { grain: "day", rows: [{ day: "2026-12-19", received: 4, newLeads: 3 }, { day: "2026-12-20", received: 8, newLeads: 5 }] }, stagesHidden: false,
  },
  first_calls: {
    totals: { came: 10, called: 8, quick: 6, reached: 5, open: 2, callMinutes: 1.5, reachMinutes: 70 },
    rules: [{ rule: "New leads", came: 10, called: 8, quick: 6, reached: 5, open: 2, callMinutes: 1.5, reachMinutes: 70 }], starts: [{ start: "NEW", came: 10, called: 8, quick: 6, reached: 5, open: 2, callMinutes: 1.5, reachMinutes: 70 }],
    ends: [{ reason: "REACHED", count: 5 }, { reason: "NO_ANSWER", count: 3 }], tries: [{ call: 1, reached: 4 }, { call: 3, reached: 1 }],
    people: [{ ...person, asked: 8, taken: 6, declined: 1, missed: 1, answerMinutes: 0.4, reached: 5 }],
    bookings: [{ ...person, booked: 4, kept: 2, missed: 1, cancelled: 0, coming: 0, noResult: 1 }], booked: { booked: 4, kept: 2, missed: 1, cancelled: 0, coming: 0, noResult: 1 },
    trend: { grain: "day", rows: [{ day: "2026-12-19", came: 4, reached: 3 }, { day: "2026-12-20", came: 6, reached: 2 }] },
  },
  partner_performance: {
    opportunities: true, money: false, firstResponseMinutes: 60, firstResponse: { basis: "CLOCK_HOURS" },
    totals: { partners: 1, withLeads: 1, leads: 3, convertedLeads: 1, won: 1, wonValue: 500 }, organisations: [],
    partners: [{ partnerId: "user-9", partner: "Global Study", organisation: null, status: "ACTIVE", leads: 3, convertedLeads: 1, opportunities: 1, won: 1, lost: 0, wonValue: 500, openNow: 0, firstResponseMinutes: 20, late: 0 }],
  },
  campaign_influence: {
    influenceDays: 90, totals: { opportunities: 70, allOpportunities: 100, open: 40, won: 20, lost: 10, createdAfter: 50, clicked: 5, openValue: 900, wonValue: 500 },
    campaigns: [{ campaignId: "camp-1", engine: "COMM_V1", name: "Intake", channel: "EMAIL", opportunities: 70, clicked: 5 }, { campaignId: "camp-2", engine: "LEGACY", name: "Reminder", channel: "SMS", opportunities: 3, clicked: 0 }],
    people: [{ ...person, opportunities: 70 }],
    records: [{ opportunityId: "opp-1", title: "BBA", ...person, amount: 10, result: "Won", createdAt: at, closedAt: at, campaigns: 2, clicked: true }],
  },
  gamification_activity: {
    totals: { earned: 50, earners: 1, spent: 10, waiting: 1, badges: 1, balance: 40 },
    people: [{ ...person, earned: 50, awards: 5, adjusted: 0, spent: 10, badges: 1, balance: 40, lastEarnedAt: at }],
    rules: [{ rule: "Call made", on: true, awards: 5, points: 50, people: 1 }, { rule: "Lead won", on: true, awards: 0, points: 0, people: 0 }], badges: [], rewards: [],
    trend: { grain: "day", rows: [{ day: "2026-12-20", earned: 50 }] },
  },
  targets: {
    totals: { targets: 1, results: 2, reached: 1, people: 2, teams: 1, teamsReached: 0 },
    targets: [{ targetId: "target-1", periodType: "MONTH", periodStart: "2026-12-01", target: "Leads converted", period: "Dec 2026", reached: 1, people: 2, reachedShare: 0.5, state: "Running" }],
    people: [{ ...person, targetId: "target-1", periodType: "MONTH", periodStart: "2026-12-01", target: "Leads converted", period: "Dec 2026", value: 12, goal: 10, share: 1.2, state: "Reached", __types: { value: "count", goal: "count" } }],
    teams: [{ team: "North", targetId: "target-1", periodType: "MONTH", periodStart: "2026-12-01", target: "Leads converted", period: "Dec 2026", value: 15, goal: 20, share: 0.75, state: "Running", __types: { value: "count", goal: "count" } }],
    byPerson: [{ person: "Asha", reached: 1, targets: 1 }], cut: false,
  },
  close_reasons: {
    totals: { won: 1, lost: 69, wonWithout: 1, lostWithout: 9, wonValue: 500, lostValue: 900 },
    lost: [{ reason: "Fees too high", opportunities: 60, value: 800, share: 60 / 69 }, { reason: null, opportunities: 9, value: 100, share: 9 / 69 }],
    won: [{ reason: null, opportunities: 1, value: 500, share: 1 }],
    people: [{ ...person, won: 1, lost: 69, wonWithout: 1, lostWithout: 9, wonValue: 500, lostValue: 900, usualLoss: "Fees too high" }],
    records: [{ opportunityId: "opp-1", title: "BBA", ...person, type: "Admission", stage: "Lost", result: "Lost", reason: "Fees too high", amount: 10, closedAt: at }],
  },
  payout_disputes: {
    admin: true, totals: { raised: 2, resolved: 1, dismissed: 0, medianDays: 3, openNow: 1, openValue: 100, heldNow: 0, heldValue: 0 },
    openDisputes: [{ partner: "Global Study", cycle: "Nov 2026", amount: 100, payoutStatus: "APPROVED", reason: "Wrong amount", raisedAt: at, days: 4 }],
    held: [], partners: [{ partner: "Global Study", raised: 2, open: 1, resolved: 1, dismissed: 0, medianDays: 3 }], people: [{ person: "Asha", resolved: 1, dismissed: 0, medianDays: 3 }],
  },
};
