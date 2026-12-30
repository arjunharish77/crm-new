// The "Add automation step" window lists steps under short headings instead of one long list
// (UI review 23 Dec 2026, W4). A step type that isn't named here still shows, under "More".

export type StepGroup<T> = { id: string; title: string; steps: T[] };

const GROUPS: Array<{ id: string; title: string; types: string[] }> = [
    { id: "messages", title: "Messages", types: ["send_email", "send_whatsapp_template", "call_with_voice_bot", "notify_user", "send_case_acknowledgement", "send_case_response"] },
    { id: "waiting", title: "Waiting", types: ["wait", "wait_until_activity", "wait_for_engagement"] },
    { id: "branching", title: "Branching", types: ["condition", "multi_if_else", "compare", "split_test", "stop"] },
    { id: "records", title: "Records", types: ["update_lead", "update_opportunity", "update_activity", "change_stage", "update_application", "change_application_stage", "clear_field", "add_opportunity", "add_activity", "tag_lead", "remove_tag", "add_to_list", "remove_from_list", "star_lead"] },
    { id: "owners", title: "Owners and sharing", types: ["assign_owner", "distribute_lead", "distribute_opportunity", "share_opportunity", "stop_share_opportunity"] },
    { id: "tasks", title: "Tasks", types: ["create_task", "apply_task_playbook", "update_task", "assign_task", "reschedule_task", "complete_task"] },
    { id: "cases", title: "Cases", types: ["create_case", "update_case", "assign_case", "add_case_to_queue", "escalate_case", "add_case_comment", "apply_case_macro", "pause_case_sla", "resume_case_sla", "close_case", "reopen_case"] },
    { id: "rewards", title: "Rewards", types: ["award_points", "evaluate_badges", "calculate_commission"] },
    { id: "connections", title: "Other tools", types: ["webhook", "call_app_action", "run_automation"] },
];

const MORE = { id: "more", title: "More" };

/**
 * Sorts the steps a trigger allows into the groups above, in the order written there. With a
 * search, keeps the steps whose name contains it, and every step of a group whose heading does
 * (so "tasks" lists the task steps). Groups left empty are dropped. The trigger is never a step
 * to add.
 */
export function groupSteps<T extends { type: string; label: string }>(steps: readonly T[], search = ""): StepGroup<T>[] {
    const query = search.trim().toLowerCase();
    const addable = steps.filter((step) => step.type !== "trigger");
    const known = new Set(GROUPS.flatMap((group) => group.types));
    const groups: StepGroup<T>[] = [
        ...GROUPS.map((group) => ({
            id: group.id,
            title: group.title,
            steps: group.types.map((type) => addable.find((step) => step.type === type)).filter((step): step is T => Boolean(step)),
        })),
        { ...MORE, steps: addable.filter((step) => !known.has(step.type)) },
    ];
    return groups
        .map((group) => (!query || group.title.toLowerCase().includes(query)
            ? group
            : { ...group, steps: group.steps.filter((step) => step.label.toLowerCase().includes(query)) }))
        .filter((group) => group.steps.length > 0);
}
