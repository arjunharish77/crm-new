import type { DemoWorkspace } from "../demo/config";

// Every name, number and address the help centre's pictures may show (owner, 27 Dec 2026: demo names,
// 1234567890-style numbers, no real names and no product or company name anywhere).
export const HELP_DATABASE = "crm_help";
export const HELP_PASSWORD = "Demo-Pictures#2026";

/** 1234567890 + n, as the CRM stores it. Leads use 0–299, parents 300–599, staff and lines from 1100. */
export const demoPhone = (n: number) => `+91${1234567890 + n}`;
export const OFFICE_NUMBER = demoPhone(1200);
export const WHATSAPP_NUMBER = demoPhone(1210);
export const VOICE_BOT_NUMBER = demoPhone(1220);

const person = (name: string, local: string, n: number, label: string) => ({ name, email: `${local}@example.com`, phone: demoPhone(1100 + n), label });

export const HELP_WORKSPACE: DemoWorkspace = {
    id: "7d3f6a2e-5b1c-4e8a-9f20-00000000be1b",
    name: "Demo Institute",
    emailDomain: "example.com",
    people: {
        admin: person("Demo Admin", "demo.admin", 0, "Admin"),
        head: person("Demo Manager", "demo.manager", 1, "Manager"),
        senior: person("Demo Counsellor 1", "demo.counsellor1", 2, "Senior counsellor"),
        priya: person("Demo Counsellor 2", "demo.counsellor2", 3, "Counsellor"),
        arjun: person("Demo Counsellor 3", "demo.counsellor3", 4, "Counsellor"),
        partner: person("Demo Partner", "demo.partner", 5, "Partner"),
    },
    // Newest enquiry first, so the top of the Leads page reads Demo Student 1, 2, 3 …
    leads: (leads) => {
        const order = [...leads.keys()].sort((a, b) => leads[a]!.createdDaysAgo - leads[b]!.createdDaysAgo);
        const place = new Map(order.map((index, n) => [index, n]));
        return leads.map((lead, index) => {
            const n = place.get(index)!;
            return { ...lead, name: `Demo Student ${n + 1}`, email: `demo.student${n + 1}@example.com`, phone: demoPhone(n), parentPhone: demoPhone(300 + n) };
        });
    },
};

// The usual demo's own names, wherever the builder wrote them (longest first).
export const REPLACE: Array<[string, string]> = [
    ["EduBridge Consultants Pvt Ltd", "Demo Partner Company"], ["EduBridge Consultants", "Demo Partner Company"], ["EduBridge", "Demo Partner"], ["EBC", "DEMO"],
    ["Unnati Demo University", "Demo Institute"], ["Unnati:", "Demo Institute:"], ["Unnati", "Demo Institute"], ["Demo Institutefy", "Unnatify"], // the product keeps its name
    ["Shiksha", "Education portal 1"], ["CollegeDunia", "Education portal 2"], ["Walk-ins and referrals → Sneha", "Walk-ins and referrals → senior counsellor"], ["Sneha", "Demo Counsellor 1"],
    ["4th Floor, 12 MG Road", "1 Demo Street"], ["Electronic City Phase 1", "1 Demo Street"], ["Whitefield", "the city centre"], ["Aadhaar", "ID card"],
    ["9845000123", OFFICE_NUMBER.slice(3)],
];
