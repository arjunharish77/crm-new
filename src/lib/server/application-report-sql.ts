// What the reports say about an application that isn't a column of its own, as SQL over `"Application" a`: the report
// builder and the reports an AI app designs read the same.

export const APPLICATION_STAGE_KINDS = ["OPEN", "ENROLLED", "CLOSED"] as const;
export const APPLICATION_CAME_IN = ["PORTAL", "PARTNER", "IMPORTED_FILE", "ADDED_BY_STAFF"] as const;
export const APPLICATION_ELIGIBILITY = ["MET", "NOT_MET", "NEEDS_INFO", "MANUAL_REVIEW", "NOT_CONFIGURED"] as const;

const stage = (what: string) => `(select ${what} from "ApplicationStage" s where s.id = a."stageId" and s."tenantId" = a."tenantId")`;
/** Every programme has stages of its own, so over all programmes a stage goes by its name, as in the applications list. */
export const STAGE_NAME_SQL = stage("btrim(s.name)");
export const STAGE_KIND_SQL = stage(`case when s."isWon" then 'ENROLLED' when s."isClosed" then 'CLOSED' else 'OPEN' end`);
export const STAGE_SINCE_SQL = `coalesce((select max(h."changedAt") from "ApplicationStageHistory" h where h."tenantId" = a."tenantId" and h."applicationId" = a.id and h."toStageId" = a."stageId"), a."createdAt")`;
export const INTAKE_NAME_SQL = `(select btrim(i.name) from "Intake" i where i.id = a."intakeId" and i."tenantId" = a."tenantId")`;
export const COURSE_NAME_SQL = `(select btrim(c.name) from "Course" c where c.id = a."courseId" and c."tenantId" = a."tenantId")`;

/** A portal's own applications carry the id of what the visitor filled in (portals/packs/education.ts), a file's the id of the import. */
export const CAME_IN_SQL = `coalesce(
  (select case when sent."partnerId" is not null then 'PARTNER' else 'PORTAL' end from "PortalSubmission" sent where sent.id = a."requestKey" and sent."tenantId" = a."tenantId"),
  case when a."partnerId" is not null then 'PARTNER' when a."requestKey" like 'import:%' then 'IMPORTED_FILE' else 'ADDED_BY_STAFF' end)`;

const LEVELS = `array['CLASS10','CLASS12','BACHELORS','MASTERS','DOCTORATE']`;
const level = (value: string) => `array_position(${LEVELS}, regexp_replace(upper(btrim(${value})), '[ _-]+', '', 'g'))`;
/**
 * The result the application's Eligibility tab shows. It is worked out there from the answers and the programme's rules
 * of that moment (lib/application-eligibility.ts) and not kept, so a report works it out as well;
 * scripts/application-reports-smoke.ts compares the two, case by case.
 */
export const ELIGIBILITY_SQL = `(select case when count(*) = 0 then 'NOT_CONFIGURED' when bool_or(checked.failed) then 'NOT_MET' when bool_or(checked.by_hand) then 'MANUAL_REVIEW' when bool_or(checked.asks) then 'NEEDS_INFO' else 'MET' end
  from (select
      (rule.level_asked and rule.level_needed is not null and fact.level < rule.level_needed) or (rule.marks_fit and fact.marks < rule."minPercentage")
        or (rule.exam_asked and fact.exams_said and not exists (select 1 from jsonb_array_elements_text(fact.exams) exam where lower(btrim(exam)) = lower(btrim(rule."requiredEntranceExam")))) as failed,
      (rule.level_asked and rule.level_needed is null) or (rule."minPercentage" is not null and not rule.marks_fit) or rule.criteria not in ('{}', 'null', 'false', '0', '""')
        or not (rule.level_asked or rule."minPercentage" is not null or rule.exam_asked) as by_hand,
      (rule.level_asked and rule.level_needed is not null and fact.level is null) or (rule.marks_fit and fact.marks is null) or (rule.exam_asked and not fact.exams_said) as asks
    from (select r.*, coalesce(r."minEducationLevel", '') <> '' as level_asked, ${level(`r."minEducationLevel"`)} as level_needed, coalesce(r."minPercentage" between 0 and 100, false) as marks_fit, coalesce(r."requiredEntranceExam", '') <> '' as exam_asked
            from "EligibilityRule" r where r."tenantId" = a."tenantId" and r."programId" = a."programId" and r."isActive" and (r."courseId" is null or r."courseId" = a."courseId")) rule
    cross join lateral (select ${level(`a."eligibilityFacts" ->> 'educationLevel'`)} as level, (a."eligibilityFacts" ->> 'percentage')::numeric as marks, coalesce((a."eligibilityFacts" ->> 'examInformationProvided')::boolean, false) as exams_said,
      case when jsonb_typeof(a."eligibilityFacts" -> 'entranceExams') = 'array' then a."eligibilityFacts" -> 'entranceExams' else '[]'::jsonb end as exams) fact) checked)`;
