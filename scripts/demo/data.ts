import { phoneForStorage } from "../../src/lib/phone";

// Deterministic Indian admissions content for the demo workspace. The same seed gives
// the same workspace, so talk tracks survive a reset.
export type Rng = () => number;
export function makeRng(seed: number): Rng {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
export const int = (rng: Rng, min: number, max: number) => min + Math.floor(rng() * (max - min + 1));
export const pick = <T,>(rng: Rng, items: readonly T[]): T => items[Math.floor(rng() * items.length)];
function weighted<T>(rng: Rng, items: ReadonlyArray<readonly [T, number]>): T {
    const total = items.reduce((sum, [, weight]) => sum + weight, 0);
    let roll = rng() * total;
    for (const [item, weight] of items) { if ((roll -= weight) < 0) return item; }
    return items[items.length - 1][0];
}

export const UNIVERSITIES = [
    { n: 1, name: "University 1", city: "Bengaluru", state: "Karnataka", flagship: "MBA", programs: ["MBA", "BBA", "M.Sc Data Science"] },
    { n: 2, name: "University 2", city: "Pune", state: "Maharashtra", flagship: "B.Tech CSE", programs: ["B.Tech CSE", "MCA", "BBA"] },
    { n: 3, name: "University 3", city: "Chennai", state: "Tamil Nadu", flagship: "MBA", programs: ["MBA", "B.Com (Hons)", "MCA"] },
    { n: 4, name: "University 4", city: "Hyderabad", state: "Telangana", flagship: "BBA", programs: ["BBA", "MBA", "B.Tech CSE"] },
    { n: 5, name: "University 5", city: "Noida", state: "Uttar Pradesh", flagship: "MCA", programs: ["MCA", "B.Tech CSE", "M.Sc Data Science"] },
    { n: 6, name: "University 6", city: "Kochi", state: "Kerala", flagship: "B.Com (Hons)", programs: ["B.Com (Hons)", "BBA", "MBA"] },
    { n: 7, name: "University 7", city: "Ahmedabad", state: "Gujarat", flagship: "M.Sc Data Science", programs: ["M.Sc Data Science", "MCA", "MBA"] },
    { n: 8, name: "University 8", city: "Jaipur", state: "Rajasthan", flagship: "MBA", programs: ["MBA", "BBA", "B.Com (Hons)"] },
] as const;

// Total programme fee in INR (catalog fee plans and opportunity amounts use the same numbers).
export const PROGRAM_FEES: Record<string, number> = { "MBA": 1_250_000, "BBA": 600_000, "B.Tech CSE": 1_600_000, "MCA": 450_000, "B.Com (Hons)": 300_000, "M.Sc Data Science": 520_000 };
export const PROGRAM_LEVEL: Record<string, "UNDERGRADUATE" | "POSTGRADUATE"> = { "MBA": "POSTGRADUATE", "BBA": "UNDERGRADUATE", "B.Tech CSE": "UNDERGRADUATE", "MCA": "POSTGRADUATE", "B.Com (Hons)": "UNDERGRADUATE", "M.Sc Data Science": "POSTGRADUATE" };

export const SOURCES = ["Website", "Meta lead ads", "Shiksha", "CollegeDunia", "Walk-in", "Referral", "Partner", "Google Ads", "Education fair"] as const;
const SOURCE_WEIGHTS = SOURCES.map((source) => [source, source === "Website" || source === "Meta lead ads" ? 5 : source === "Shiksha" || source === "CollegeDunia" || source === "Google Ads" ? 3 : 2] as const);
export const COURSES = ["MBA", "BBA", "B.Tech CSE", "MCA", "B.Com (Hons)", "M.Sc Data Science"] as const;
export const INTAKES = ["Aug 2026", "Jan 2027"] as const;
export const ENTRANCE_EXAMS = ["CAT", "MAT", "CMAT", "JEE Main", "CUET", "None"] as const;
// D5's status keys, in funnel order (NEW/CONTACTED/QUALIFIED/CONVERTED/LOST keep their keys).
export const LEAD_STATUS_FLOW = ["NEW", "CONTACTED", "COUNSELLING_SCHEDULED", "COUNSELLED", "QUALIFIED", "APPLICATION_STARTED", "CONVERTED", "LOST"] as const;
const STATUS_WEIGHTS = [["NEW", 18], ["CONTACTED", 16], ["COUNSELLING_SCHEDULED", 10], ["COUNSELLED", 12], ["QUALIFIED", 14], ["APPLICATION_STARTED", 12], ["CONVERTED", 8], ["LOST", 10]] as const;

const CITIES = [
    ["Bengaluru", "Karnataka"], ["Mysuru", "Karnataka"], ["Chennai", "Tamil Nadu"], ["Coimbatore", "Tamil Nadu"], ["Hyderabad", "Telangana"], ["Pune", "Maharashtra"],
    ["Mumbai", "Maharashtra"], ["Nagpur", "Maharashtra"], ["Kochi", "Kerala"], ["Thiruvananthapuram", "Kerala"], ["Ahmedabad", "Gujarat"], ["Jaipur", "Rajasthan"],
    ["Lucknow", "Uttar Pradesh"], ["Noida", "Uttar Pradesh"], ["Patna", "Bihar"], ["Bhopal", "Madhya Pradesh"], ["Kolkata", "West Bengal"], ["Bhubaneswar", "Odisha"],
    ["Guwahati", "Assam"], ["Chandigarh", "Chandigarh"], ["Visakhapatnam", "Andhra Pradesh"], ["Indore", "Madhya Pradesh"], ["Dehradun", "Uttarakhand"], ["Delhi", "Delhi"],
] as const;
const FIRST = ["Aarav", "Vivaan", "Aditya", "Vihaan", "Arjun", "Sai", "Reyansh", "Krishna", "Ishaan", "Shaurya", "Atharv", "Kabir", "Rohan", "Karthik", "Siddharth", "Nikhil", "Pranav", "Harsh", "Yash", "Rahul",
    "Aanya", "Diya", "Saanvi", "Ananya", "Aadhya", "Pari", "Myra", "Ira", "Kavya", "Meera", "Sneha", "Pooja", "Riya", "Nandini", "Shreya", "Lakshmi", "Divya", "Fatima", "Simran", "Tanvi"] as const;
const LAST = ["Sharma", "Verma", "Iyer", "Nair", "Reddy", "Patel", "Shah", "Kulkarni", "Deshpande", "Menon", "Pillai", "Rao", "Gupta", "Agarwal", "Mehta", "Joshi", "Chatterjee", "Banerjee", "Das", "Mukherjee",
    "Singh", "Yadav", "Khan", "Fernandes", "D'Souza", "Naidu", "Hegde", "Bhat", "Mishra", "Tiwari", "Saxena", "Kapoor", "Malhotra", "Sethi", "Ghosh", "Bose", "Gowda", "Shetty", "Ansari", "Thomas"] as const;
// Mobile series that are valid Indian mobile ranges (TRAI numbering, libphonenumber metadata).
const MOBILE_PREFIXES = ["98", "97", "96", "95", "94", "93", "91", "90", "89", "88", "87", "86", "85", "84", "83", "82", "81", "80", "79", "78", "77", "76", "75", "74", "73", "70", "63", "62"] as const;

export function indianMobile(rng: Rng): string {
    for (let attempt = 0; attempt < 50; attempt++) {
        const candidate = `+91${pick(rng, MOBILE_PREFIXES)}${String(int(rng, 0, 99_999_999)).padStart(8, "0")}`;
        try { if (phoneForStorage(candidate, "IN") === candidate) return candidate; } catch { /* not a valid range: draw again */ }
    }
    throw new Error("Could not draw a valid Indian mobile number");
}

const emailPart = (value: string) => value.toLowerCase().replace(/[^a-z]/g, "");

export type LeadSpec = { name: string; email: string; phone: string; parentPhone: string; city: string; state: string; source: string; course: string; intake: string; twelfthPercent: number; budgetInr: number; entranceExam: string; statusKey: string; createdDaysAgo: number; ownerSlot: number };
export function generateLeads(count: number, rng: Rng, ownerSlots: number): LeadSpec[] {
    const seen = new Set<string>();
    const leads: LeadSpec[] = [];
    for (let i = 0; i < count; i++) {
        const first = pick(rng, FIRST);
        const last = pick(rng, LAST);
        let email = `${emailPart(first)}.${emailPart(last)}@mail.example`;
        for (let n = 2; seen.has(email); n++) email = `${emailPart(first)}.${emailPart(last)}${n}@mail.example`;
        seen.add(email);
        const [city, state] = pick(rng, CITIES);
        const course = pick(rng, COURSES);
        // Every source appears at least once, then by weight.
        const source = i < SOURCES.length ? SOURCES[i] : weighted(rng, SOURCE_WEIGHTS);
        leads.push({
            name: `${first} ${last}`,
            email,
            phone: indianMobile(rng),
            parentPhone: indianMobile(rng),
            city, state, source, course,
            intake: weighted(rng, [["Aug 2026", 4], ["Jan 2027", 1]] as const),
            twelfthPercent: int(rng, 45, 98),
            budgetInr: Math.round(PROGRAM_FEES[course] * (0.7 + rng() * 0.6) / 10_000) * 10_000,
            entranceExam: course === "MBA" ? pick(rng, ["CAT", "MAT", "CMAT", "None"] as const) : course === "B.Tech CSE" ? pick(rng, ["JEE Main", "CUET"] as const) : pick(rng, ["CUET", "None"] as const),
            statusKey: weighted(rng, STATUS_WEIGHTS),
            createdDaysAgo: int(rng, 0, 90),
            ownerSlot: i % ownerSlots,
        });
    }
    return leads;
}

export type OpportunitySpec = { leadIndex: number; universityN: number; title: string; stageIndex: number; amountInr: number; closeInDays: number; createdDaysAgo: number };
const STAGE_WEIGHTS = [[0, 20], [1, 18], [2, 16], [3, 12], [4, 10], [5, 12], [6, 12]] as const; // Enquiry … Fee paid (won), Lost
const LATER_STATUSES = new Set(["COUNSELLED", "QUALIFIED", "APPLICATION_STARTED", "CONVERTED"]);
export function generateOpportunities(leads: LeadSpec[], count: number, rng: Rng): OpportunitySpec[] {
    const preferred = leads.map((lead, index) => ({ lead, index })).filter(({ lead }) => LATER_STATUSES.has(lead.statusKey)).map(({ index }) => index);
    const rest = leads.map((_, index) => index).filter((index) => !preferred.includes(index));
    const order = [...preferred, ...rest];
    const result: OpportunitySpec[] = [];
    for (let i = 0; i < count; i++) {
        const leadIndex = order[i % order.length];
        const university = UNIVERSITIES[i % UNIVERSITIES.length];
        const lead = leads[leadIndex];
        const stageIndex = lead.statusKey === "CONVERTED" ? 5 : lead.statusKey === "LOST" ? 6 : i < 7 ? i : weighted(rng, STAGE_WEIGHTS);
        const scholarship = pick(rng, [0, 0, 0.1, 0.15, 0.25] as const);
        result.push({
            leadIndex,
            universityN: university.n,
            title: `${university.name} – ${university.flagship} 2026`,
            stageIndex,
            amountInr: Math.round(PROGRAM_FEES[university.flagship] * (1 - scholarship)),
            closeInDays: stageIndex >= 5 ? -int(rng, 1, 40) : int(rng, 5, 120),
            createdDaysAgo: Math.min(lead.createdDaysAgo, int(rng, 0, 75)),
        });
    }
    return result;
}
