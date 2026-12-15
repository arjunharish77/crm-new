/**
 * A configuration problem that stops the process before it starts. The message names the code and
 * the setting, never its value, so it is safe to print.
 */
export class CommConfigError extends Error {
  readonly code: string;
  readonly setting: string | undefined;

  constructor(code: string, setting?: string) {
    super(setting ? `${code}: ${setting}` : code);
    this.name = "CommConfigError";
    this.code = code;
    this.setting = setting;
  }
}
