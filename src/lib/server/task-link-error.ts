/** A link on a task (or its owner) that this person can't use. `field` is the part of the request it came from. */
export class TaskLinkNotAllowedError extends Error {
  constructor(readonly field: string, readonly userMessage: string) {
    super(`TASK_LINK_NOT_ALLOWED:${field}`);
    this.name = "TaskLinkNotAllowedError";
  }
}
