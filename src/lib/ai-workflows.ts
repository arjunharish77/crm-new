/** Record workflows shared by the assistant picker and server dispatcher. */
export const AI_RECORD_WORKFLOWS = [
  { key: "review_qualification", label: "Qualification review", description: "Identify missing qualification details and questions for the next conversation." },
  { key: "plan_reengagement", label: "Follow-up plan", description: "Review engagement gaps and suggest three next steps for a stalled record." },
  { key: "prepare_objection_coaching", label: "Objection preparation", description: "Separate recorded objections from possible concerns and prepare responses." },
  { key: "prepare_handoff", label: "Rep handoff brief", description: "Prepare context, open commitments and a checklist for the next owner." },
] as const;
export type AiRecordWorkflow = typeof AI_RECORD_WORKFLOWS[number]["key"];

/** The other AI actions of a record: the buttons of the AI window and the names on the usage page. */
export const AI_RECORD_ACTIONS = [
  { key: "summarize_record", label: "Summarize" },
  { key: "explain_timeline", label: "Explain timeline" },
  { key: "prepare_call_notes", label: "Prepare call notes" },
  { key: "suggest_next_task", label: "Suggest next task" },
  { key: "explain_predictive_score", label: "Explain predictive score" },
  { key: "prepare_manager_review", label: "Prepare manager review" },
] as const;
