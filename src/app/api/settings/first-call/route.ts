import { firstCallRoute } from "@/lib/server/first-call/http";
import { firstCallSetup, saveCallSettings } from "@/lib/server/first-call/settings";

// Settings › Calling › First calls.
export const GET = (request: Request) => firstCallRoute(request, firstCallSetup, { admin: true });
export const PUT = (request: Request) => firstCallRoute(request, (user, body) => saveCallSettings(user, body), { admin: true });
