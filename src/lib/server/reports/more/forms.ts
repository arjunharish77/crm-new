import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { byMost, GROUP_LIMIT, ReportSql, type MoreEnv, type Row } from "@/lib/server/reports/more/env";

// Form results (#241): what each form, link source, device, page and question brought in. Form
// drop-off covers the step people leave at; visits are recorded per step, not per question. The
// device and the page people came from are kept since 23 Dec 2026 (lib/forms/submission-visit.ts):
// empty for earlier submissions and for forms filled in by staff.

// People who see every record count every submission; anyone else, those whose lead they can open.
async function submissionsSql(sql: ReportSql, opportunities: boolean) {
  const { env } = sql;
  const leads = await sql.records("lead", "id, status");
  const deals = opportunities ? await sql.records("opportunity", `id, "stageId"`, { from: null, to: null, ownerIds: null, teamId: null }) : null;
  const tenant = sql.bind(env.tenantId);
  return {
    tenant,
    text: `with leads as materialized (${leads}),
      statuses as materialized (select status, crm_lead_status_category(${tenant}, status) = 'CONVERTED' as converted from (select distinct status from leads) used),
      deals as materialized (${deals ? `select deal.id, stage."isWon" as won from (${deals}) deal left join "StageDefinition" stage on stage.id = deal."stageId"` : `select null::text as id, false as won where false`}),
      sent as (
        select form.id as "formId", form.name as form, item.id, item.data, item."isDuplicate", item."createdAt", item."userAgent" as device, item.referrer as page,
               lead.id as "leadId", statuses.converted, deal.id as "dealId", deal.won,
               btrim(coalesce(item."utmParams" ->> 'utm_source', '')) as source, btrim(coalesce(item."utmParams" ->> 'utm_medium', '')) as medium, btrim(coalesce(item."utmParams" ->> 'utm_campaign', '')) as campaign
        from "FormSubmission" item join "Form" form on form.id = item."formId" and form."tenantId" = ${tenant}
        left join leads lead on lead.id = item."leadId" left join statuses on statuses.status = lead.status left join deals deal on deal.id = item."opportunityId"
        where item."tenantId" = ${tenant} and item.status <> 'SPAM' and ${sql.inPeriod(`item."createdAt"`)}${env.everything ? "" : " and lead.id is not null"}
      )`,
  };
}

const COUNTS = `count(*)::int as submissions, count(*) filter (where "isDuplicate")::int as "alreadyLeads", count(distinct "leadId")::int as leads,
  count(distinct "leadId") filter (where converted)::int as converted, count(distinct "dealId")::int as opportunities, count(distinct "dealId") filter (where won)::int as won`;

/** The questions on a form today, by the name their answers are kept under (lib/forms/form-answers.ts). */
export function formQuestions(config: any): Array<{ key: string; question: string; required: boolean; conditional: boolean }> {
  const fields: any[] = Array.isArray(config?.fields) ? config.fields : [];
  const conditionalParts = (parts: any) => new Set((Array.isArray(parts) ? parts : []).filter((part: any) => part?.logic?.fieldId).map((part: any) => part.id));
  const [sections, tabs] = [conditionalParts(config?.sections), conditionalParts(config?.tabs)];
  const tabOf = new Map((Array.isArray(config?.sections) ? config.sections : []).map((section: any) => [section?.id, section?.tabId]));
  const seen = new Set<string>();
  return fields.flatMap((field) => {
    const key = String(field?.mapping || field?.label || field?.id || "");
    if (!key || seen.has(key) || String(field.type ?? "").toUpperCase() === "HIDDEN") return [];
    seen.add(key);
    return [{ key, question: String(field.label || key), required: !!field.required, conditional: !!field.logic?.fieldId || sections.has(field.sectionId) || tabs.has(field.tabId ?? tabOf.get(field.sectionId)) }];
  });
}

export async function formResults(env: MoreEnv) {
  const opportunities = env.user.isPlatformAdmin || (await isFeatureEnabledForTenant(env.tenantId, "opportunityEnabled"));
  const [figures, answers, config] = [new ReportSql(env), new ReportSql(env), new ReportSql(env)];
  const [counted, answered] = [await submissionsSql(figures, opportunities), await submissionsSql(answers, false)];
  const [rows, answerRows, forms] = await Promise.all([
    figures.run(`${counted.text}
      select grouping("formId") as "noForm", grouping(source) as "noSource", grouping(device) as "noDevice", grouping(page) as "noPage", "formId", max(form) as form, source, medium, campaign, device, page, ${COUNTS}
      from sent group by grouping sets ((), ("formId"), (source, medium, campaign), (device), (page))`),
    // A blank answer is saved as nothing at all, or as an empty value from older versions of a form.
    answers.run<{ formId: string; key: string; answered: number }>(`${answered.text}
      select "formId", answer.key, count(*)::int as answered from sent cross join lateral jsonb_each(case when jsonb_typeof(data) = 'object' then data else '{}'::jsonb end) answer
      where answer.key not in ('_modules', 'leadId', 'opportunityId') and answer.value not in ('null'::jsonb, '""'::jsonb, '[]'::jsonb, '{}'::jsonb)
      group by "formId", answer.key`),
    config.run<{ id: string; config: any }>(`select id, config from "Form" where "tenantId" = ${config.bind(env.tenantId)} and "deletedAt" is null`),
  ]);
  const plain = ({ noForm: _a, noSource: _b, noDevice: _h, noPage: _i, formId: _c, form: _d, source: _e, medium: _f, campaign: _g, device: _j, page: _k, ...counts }: Row): Row => counts;
  const by = (flag: string) => rows.filter((row) => Number(row[flag]) === 0);
  const formRows = by("noForm").map((row): Row => ({ formId: row.formId, form: row.form, live: forms.some((form) => form.id === row.formId), ...plain(row) })).sort(byMost("submissions", "form"));
  const answeredBy = new Map(answerRows.map((row) => [`${row.formId}|${row.key}`, row.answered]));
  return {
    opportunities: !!opportunities,
    totals: plain(rows.find((row) => ["noForm", "noSource", "noDevice", "noPage"].every((flag) => Number(row[flag]) === 1)) ?? { submissions: 0 }),
    forms: formRows,
    sources: by("noSource").map((row): Row => ({ tagged: !!(row.source || row.medium || row.campaign), source: row.source || (row.medium || row.campaign ? "Not given" : "No campaign tags on the link"), medium: row.medium || null, campaign: row.campaign || null, ...plain(row) })).sort(byMost("submissions", "source")).slice(0, GROUP_LIMIT),
    devices: by("noDevice").map((row): Row => ({ device: row.device, ...plain(row) })).sort(byMost("submissions", "device")),
    pages: by("noPage").map((row): Row => ({ page: row.page, ...plain(row) })).sort(byMost("submissions", "page")).slice(0, GROUP_LIMIT),
    questions: formRows.flatMap((form): Row[] => formQuestions(forms.find((item) => item.id === form.formId)?.config)
      .map(({ key, ...question }) => ({ formId: form.formId, form: form.form, ...question, submissions: form.submissions, answered: answeredBy.get(`${form.formId}|${key}`) ?? 0 }))),
  };
}
