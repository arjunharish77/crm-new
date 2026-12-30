import type { PortalLogEntry } from "../portal-api";

const PARTS: Record<string, string> = { signIn: "sign-in", privacy: "privacy", lead: "leads", pack: "what it makes in the CRM", partners: "partners", questions: "questions", uploads: "files", messages: "messages", staff: "filling in for somebody", interviews: "interviews", stageWords: "words for stages", closedText: "text when closed" };
/** One line of a portal's history, in words. */
export function logWords({ action, version, details }: Pick<PortalLogEntry, "action" | "version" | "details">): string {
    const own = details ?? {}, text = (key: string) => typeof own[key] === "string" ? own[key] as string : "", number = version ?? (typeof own.version === "number" ? own.version : null), which = number ? `Version ${number}` : "A version", note = text("note") ? `: ${text("note")}` : "";
    switch (action) {
        case "CREATED": return "Portal made";
        case "RENAMED": return `Renamed to ${text("name")}`;
        case "SETTINGS_CHANGED": { const changed = Array.isArray(own.changed) ? own.changed.map((key) => PARTS[String(key)]).filter(Boolean) : []; return `Settings changed${changed.length ? `: ${changed.join(", ")}` : ""}`; }
        case "CLOSED": return "Portal closed";
        case "OPENED": return "Portal opened again";
        case "DELETED": return "Portal deleted";
        case "TO_STAGING": return `${which} put on staging${note}`;
        case "TO_LIVE": return `${which} published to live${note}`;
        case "WENT_BACK": return `Live went back to version ${number ?? ""}`.trim() + note;
        case "DRAFT_KEPT": return `${which} kept before changes with an AI app`;
        case "RESTORED": return `${which} put into the draft`;
        case "ADDRESS_ADDED": return `Web address ${text("hostname")} added`;
        case "ADDRESS_CONNECTED": return `Web address ${text("hostname")} connected`;
        case "ADDRESS_MAIN": return `${text("hostname")} made the main address`;
        case "ADDRESS_REMOVED": return `Web address ${text("hostname")} removed`;
        case "TESTER_ADDED": return `Tester ${text("name")} added`;
        case "TESTER_REMOVED": return `Tester ${text("name")} removed`;
        case "INTERVIEWER_ADDED": return `${text("name") || "Somebody"} holds interviews`;
        case "INTERVIEWER_REMOVED": return `${text("name") || "Somebody"} doesn't hold interviews any more`;
        case "LINK_SENT": return "The portal's link sent to a lead";
        case "LINK_MADE": return "Sign-in link made for a person";
        case "LINK_USED": return `Somebody signed in with the link${text("madeBy") ? ` from ${text("madeBy")}` : ""}`;
        case "LINK_CANCELLED": return "Sign-in link cancelled";
        case "VIEWED_AS": return "Looked at the portal as a person";
        case "FILLING_FOR": return "Filled something in for a person";
        case "FILE_DELETED": return `File ${text("name")} deleted`.replace("  ", " ");
        default: return "Something else changed";
    }
}
