import { getActingUserById } from "@/lib/server/acting-user";
import { assertPersonMayUseMcp } from "@/lib/server/mcp/access";
import { mcpIssuer } from "@/lib/server/mcp/address";
import { createSignInCode, readSignInRequest } from "@/lib/server/mcp/connections";
import { logEvent } from "@/lib/server/logger";
import { McpRefusedError } from "@/lib/server/mcp/refused";

// The Allow screen (docs/crm/modules/mcp.md, Signing in). The person is signed in to the CRM as usual; this
// decides what the screen may say and where they go next.

type SignedIn = { id: string; tenantId: string | null; roleId?: string | null; sessionId?: string | null; isImpersonating?: boolean };

export type AllowScreen =
  /** Not on the approved list, or a return address that isn't: shown here, nobody is sent anywhere. */
  | { state: "UNKNOWN_APP"; clientId: string | null }
  | { state: "REFUSED"; app: string; message: string; backTo: string }
  | { state: "GO_BACK"; backTo: string }
  | { state: "ASK"; app: string; person: string; workspace: string; canChange: boolean; showContacts: boolean };

function backTo(redirectUri: string, values: Record<string, string | null>) {
  const url = new URL(redirectUri);
  // `iss`: lets the app tell our answer from another server's (RFC 9207).
  for (const [key, value] of Object.entries({ ...values, iss: mcpIssuer() })) if (value !== null) url.searchParams.set(key, value);
  return url.toString();
}

async function check(person: SignedIn, params: URLSearchParams) {
  const read = await readSignInRequest(params);
  if (read.kind === "unknown") {
    logEvent("warn", "MCP sign-in from an app that isn't approved", { app: read.clientId });
    return { screen: { state: "UNKNOWN_APP", clientId: read.clientId } satisfies AllowScreen };
  }
  if (read.kind === "problem") return { screen: { state: "GO_BACK", backTo: backTo(read.redirectUri, { error: read.problem.error, error_description: read.problem.description, state: read.state }) } satisfies AllowScreen };
  const { request } = read;
  const denied = backTo(request.redirectUri, { error: "access_denied", state: request.state });
  const refuse = (message: string) => ({ screen: { state: "REFUSED", app: request.appName, message, backTo: denied } satisfies AllowScreen });
  // P4: nobody connects an AI app to an account they are only visiting.
  if (person.isImpersonating) return refuse("You are signed in as another user. AI apps can only be connected by the person themselves.");
  if (!person.tenantId) return refuse("Super Admin accounts can't be used with AI apps.");
  try {
    const user = await getActingUserById(person.id);
    const access = await assertPersonMayUseMcp(user, person.tenantId, request.appId, { at: "SCREEN" });
    return { request, denied, tenantId: person.tenantId, user: user!, access };
  } catch (error) {
    if (error instanceof McpRefusedError) return refuse(error.message);
    throw error;
  }
}

export async function readAllowScreen(person: SignedIn, params: URLSearchParams): Promise<AllowScreen> {
  const result = await check(person, params);
  if ("screen" in result) return result.screen!;
  const { user, access, request } = result;
  return {
    state: "ASK", app: request.appName, person: user.name || user.email, workspace: user.tenantName ?? "your workspace",
    canChange: access.settings.changesEnabled && access.level === "CHANGE", showContacts: access.settings.showContacts,
  };
}

/** Allow or Cancel was pressed. Everything is checked again: the screen may have been open for a while. */
export async function answerAllowScreen(person: SignedIn, params: URLSearchParams, allow: boolean): Promise<AllowScreen> {
  const result = await check(person, params);
  if ("screen" in result) return result.screen!;
  if (!allow) return { state: "GO_BACK", backTo: result.denied };
  const code = await createSignInCode({ id: person.id, tenantId: result.tenantId, roleId: person.roleId, sessionId: person.sessionId }, result.request);
  return { state: "GO_BACK", backTo: backTo(result.request.redirectUri, { code, state: result.request.state }) };
}
