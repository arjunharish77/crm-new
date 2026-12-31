import { firstCallRoute } from "@/lib/server/first-call/http";
import { deleteRule, saveRule, switchRule } from "@/lib/server/first-call/settings";

type Context = { params: Promise<{ id: string }> };
export const PUT = async (request: Request, { params }: Context) => { const { id } = await params; return firstCallRoute(request, (user, body) => saveRule(user, id, body), { admin: true }); };
/** On or off. */
export const PATCH = async (request: Request, { params }: Context) => { const { id } = await params; return firstCallRoute(request, (user, body) => switchRule(user, id, body), { admin: true }); };
export const DELETE = async (request: Request, { params }: Context) => { const { id } = await params; return firstCallRoute(request, (user) => deleteRule(user, id), { admin: true }); };
