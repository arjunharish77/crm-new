// When a lead goes for good (a privacy deletion, or out of the recycle bin), the tickets about it stay: they are the
// staff's own work, with their own words and files. What the CRM had copied into them from the lead goes: the answers
// of the questions that start from a lead detail, also when the raiser had changed them.

const FROM_LEAD = `select q ->> 'id' from jsonb_array_elements(t.questions) q where coalesce(q ->> 'leadField', '') <> ''`;

/** `where` picks the tickets, under the alias `t`; $1 is the workspace. */
export const clearLeadAnswersSql = (where: string) =>
  `update "InternalTicket" t set answers = t.answers - array(${FROM_LEAD}), "updatedAt" = now()
    where t."tenantId" = $1 and (${where}) and exists (${FROM_LEAD} and t.answers ? (q ->> 'id'))`;
