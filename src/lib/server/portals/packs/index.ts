import { education } from "./education";
import { request } from "./request";
import type { PackServer } from "./types";

const PACKS: Record<string, PackServer> = { education, request };
export const packServer = (key: string): PackServer => PACKS[key] ?? request;
export type { PackServer, PackSite, Requirement, Stage } from "./types";
