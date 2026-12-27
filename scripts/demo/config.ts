// Demo workspace identity, flags and safety rules. Pure: no database and no env reads
// except through arguments, so it is unit-tested.
import { NOT_BUILT_MODULE_KEYS } from "../../src/lib/module-availability";
export type DemoWorkspace = {
    id: string; name: string; emailDomain: string;
    /** Other names and numbers than the usual ones (the help centre's pictures, scripts/help/demo.ts). */
    people?: Record<string, { name: string; phone: string; email: string; label: string }>;
    leads?: (leads: import("./data").LeadSpec[]) => import("./data").LeadSpec[];
};
export const DEMO_WORKSPACE: DemoWorkspace = { id: "7d3f6a2e-5b1c-4e8a-9f20-1a2b3c4d5e6f", name: "Unnati Demo University", emailDomain: "unnati-demo.example" };
// The smoke test builds and removes its own workspace, so it never touches a real demo.
export const SMOKE_WORKSPACE: DemoWorkspace = { id: "7d3f6a2e-5b1c-4e8a-9f20-0000000051e0", name: "Unnati Demo University (smoke)", emailDomain: "unnati-demo-smoke.example" };
export const DEFAULT_DEMO_PASSWORD = "Unnati-Demo#2026";

export type DemoSize = "full" | "small";
export type DemoCounts = { leads: number; opportunities: number; activities: number; applications: number; cases: number; formSubmissions: number; partnerOpportunities: number };
export const DEMO_SIZES: Record<DemoSize, DemoCounts> = {
    full: { leads: 300, opportunities: 120, activities: 600, applications: 40, cases: 24, formSubmissions: 60, partnerOpportunities: 12 },
    small: { leads: 30, opportunities: 12, activities: 60, applications: 6, cases: 4, formSubmissions: 8, partnerOpportunities: 3 },
};

export class DemoUsageError extends Error {}
export class DemoSafetyError extends Error {}

export type DemoArgs = { reset: boolean; confirmProduction: boolean; size: DemoSize };
export function parseDemoArgs(argv: string[]): DemoArgs {
    const args: DemoArgs = { reset: false, confirmProduction: false, size: "full" };
    for (const arg of argv) {
        if (arg === "--reset") args.reset = true;
        else if (arg === "--confirm-production") args.confirmProduction = true;
        else if (arg.startsWith("--size=")) {
            const size = arg.slice("--size=".length);
            if (size !== "full" && size !== "small") throw new DemoUsageError("--size must be full or small");
            args.size = size;
        } else throw new DemoUsageError(`Unknown option ${arg}. Use --reset, --size=full|small, --confirm-production.`);
    }
    return args;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
export function isLocalDatabase(url: string): boolean {
    try { return LOCAL_HOSTS.has(new URL(url).hostname); } catch { return false; }
}

export function assertSafeTarget(urls: string[], args: DemoArgs): void {
    const remote = urls.filter((url) => !isLocalDatabase(url)).map((url) => { try { return new URL(url).hostname; } catch { return "an unparseable URL"; } });
    if (remote.length && !args.confirmProduction) {
        throw new DemoSafetyError(`The database host ${[...new Set(remote)].join(", ")} is not local. Re-run with --confirm-production to build the demo workspace there (other workspaces are never touched).`);
    }
}

// The default password is in this repository: only a local database may use it.
export function assertDemoPassword(urls: string[], password: { isDefault: boolean }): void {
    if (password.isDefault && urls.some((url) => !isLocalDatabase(url))) throw new DemoSafetyError("Set DEMO_PASSWORD to seed a non-local database (the default demo password is local-only).");
}

// Voice bots and the catalogue modules that are not built yet stay off in the demo.
export const DEMO_MODULES_OFF: readonly string[] = ["VOICE_BOT", "MCP", ...NOT_BUILT_MODULE_KEYS];
export function demoModuleSelection(catalogKeys: string[]): Record<string, boolean> {
    return Object.fromEntries(catalogKeys.map((key) => [key, !DEMO_MODULES_OFF.includes(key)]));
}

export function demoPassword(env: Record<string, string | undefined>): { password: string; isDefault: boolean } {
    const fromEnv = env.DEMO_PASSWORD?.trim();
    return fromEnv ? { password: fromEnv, isDefault: false } : { password: DEFAULT_DEMO_PASSWORD, isDefault: true };
}
