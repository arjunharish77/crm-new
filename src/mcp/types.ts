import type { z } from "zod";
import type { ModuleNeed } from "@/lib/module-access";
import type { McpCaller } from "@/lib/server/mcp/access";
import type { RequestView } from "@/lib/mcp/request-view";

// How a CRM module offers its tools to AI apps (docs/crm/modules/mcp.md, "Room to grow"). A module is one
// file in src/mcp/modules and one line in registry.ts; sign-in, limits, hiding, the log and the settings
// screens read these descriptions and need no change.

/** read: only reads. everyday: done at once. sensitive: a person confirms it inside the CRM first. */
export type ToolLevel = "read" | "everyday" | "sensitive";

export type ToolContext = {
  caller: McpCaller;
  /**
   * Whose eyes READS use: the caller, with phones and emails hidden by the CRM's own field rules unless the
   * workspace shows them to AI apps. Use this one for everything that ends up in an answer.
   */
  reader: McpCaller["user"];
  /**
   * The caller as they are in the CRM, for WRITING. (With contacts hidden, the CRM would drop a phone
   * number they asked to save.) Never put what it reads into an answer.
   */
  writer: McpCaller["user"];
  /** For an everyday tool that has a part a person confirms (`request`): saves that part and says where it waits. */
  ask<Payload extends Record<string, unknown>>(prepared: PreparedRequest<Payload>): Promise<WaitingPart>;
};

/** Where the part that wasn't done yet waits. */
export type WaitingPart = { requestId: string; expiresAt: string; confirmIn: string };

export type ToolAnswer = {
  /** What the AI gets, picked field by field. */
  data: unknown;
  /** Which records it came from: for the log and the daily limit. */
  recordType?: string;
  recordIds?: readonly string[];
  /** Records read. Left out: the number of ids. */
  count?: number;
};

/** What a sensitive tool wants to do, with everything checked and nothing done. */
export type PreparedRequest<Payload> = {
  /** Exactly what runs after Confirm. Kept as it is; no phone number or address belongs in it, unless the change is one of a phone or address. */
  payload: Payload;
  recordType: string;
  recordIds: readonly string[];
};

/**
 * A sensitive tool in three parts. The AI app only ever reaches `prepare`. The other two run when the
 * person opens the request and presses Confirm in the CRM, from the saved payload.
 */
export type RequestParts<Payload = any, Input = any> = {
  prepare(context: ToolContext, input: Input): Promise<PreparedRequest<Payload>>;
  /**
   * What the person sees, worked out again each time. `viewer`: who is looking, and whose rights decide what
   * is shown. `actor`: who it will run as (for an agent, its responsible person).
   */
  preview(people: { viewer: McpCaller["user"]; actor: McpCaller["user"] }, payload: Payload): Promise<RequestView>;
  /** Does it, as `actor`. The message is also shown to the AI app: no contact details in it. */
  confirm(run: { actor: McpCaller["user"]; requestId: string }, payload: Payload): Promise<{ message: string }>;
};

type ToolParts<Input extends z.ZodObject> = {
  name: string;
  title: string;
  description: string;
  version: number;
  /** Agents get no tool that means "me". */
  callers: ReadonlyArray<"PERSON" | "AGENT">;
  /** Only for workspace admins, and only while they are one. (A role level can't say this: one that isn't set allows.) */
  adminOnly?: true;
  /** Workspace modules that must be on. */
  workspaceModules?: readonly string[];
  /** The part of the role it needs, or null with the reason why none applies. Applications have rights of their own instead of a level.
   *  `allowed`: a rule that isn't a part of the role, such as "workspace admins only". The CRM's function checks it again. */
  permission: { module: string; need: ModuleNeed } | { applications: "read" | "create" | "update" } | { allowed: (user: McpCaller["user"]) => boolean } | { none: string };
  /** Always a strict object: an unknown input is refused, never ignored. */
  input: Input;
  /** It reaches an address outside the CRM. */
  openWorld?: true;
  /** It can replace a value that is there. AI apps are told so (destructiveHint) and may ask the person first. */
  overwrites?: true;
  /** Inputs whose values are choices from the CRM's own lists. Only these are written to the log. */
  choices?: readonly string[];
};

export type McpTool<Input extends z.ZodObject = z.ZodObject> = ToolParts<Input> & (
  | {
    level: "read" | "everyday"; run(context: ToolContext, input: z.output<Input>): Promise<ToolAnswer>;
    /** The part of what it does that a person confirms in the CRM first (`context.ask`), such as a changed phone number. */
    request?: Pick<RequestParts, "preview" | "confirm"> & { title: string };
  }
  | { level: "sensitive"; request: RequestParts }
);

/**
 * A guided prompt: a ready question the person picks in their AI app ("Plan my day"). It is only text; the
 * AI then uses the tools, with every check they have. It is offered when the caller has all of `tools`.
 */
export type McpPrompt = {
  name: string;
  title: string;
  description: string;
  callers: ReadonlyArray<"PERSON" | "AGENT">;
  tools: readonly string[];
  inputs?: ReadonlyArray<{ name: string; description: string; required: boolean }>;
  text(input: Record<string, string>): string;
};

export type McpModule = { key: string; label: string; tools: readonly McpTool[]; prompts?: readonly McpPrompt[] };

/** Keeps the input's type inside `run`, and gives the registry one common type. */
export function defineTool<Input extends z.ZodObject>(tool: McpTool<Input>): McpTool {
  return tool as unknown as McpTool;
}

/** The same for a tool a person confirms first; the payload's type goes from `prepare` to the other two. */
export function defineSensitiveTool<Input extends z.ZodObject, Payload extends Record<string, unknown>>(tool: ToolParts<Input> & { request: RequestParts<Payload, z.output<Input>> }): McpTool {
  return { ...tool, level: "sensitive" } as unknown as McpTool;
}

/** What runs for a saved request of this tool, or null when it has none. */
export const requestOf = (tool: McpTool): Pick<RequestParts, "preview" | "confirm"> | null => (tool.level === "sensitive" ? tool.request : tool.request ?? null);

/** A refusal whose words are written for the person: shown to the AI as they are (with contacts hidden). */
export class ToolError extends Error {}
