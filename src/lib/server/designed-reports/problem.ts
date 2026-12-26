/** Everything that is wrong with a report's design, in words an AI app can act on. */
export class DesignProblemError extends Error {
  constructor(public problems: string[]) {
    super(`This report can't be worked out yet:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    this.name = "DesignProblemError";
  }
}
