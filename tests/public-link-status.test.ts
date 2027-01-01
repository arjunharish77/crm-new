import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ form: vi.fn(), survey: vi.fn() }));
vi.mock("@/lib/server/crm", () => ({ getPublicForm: mocks.form }));
vi.mock("@/lib/server/public-form-context", () => ({ withPublicFormContext: (_identifier: string, work: () => Promise<unknown>) => work() }));
vi.mock("@/lib/server/tenant-branding-read", () => ({ findBrandingForPublicForm: async () => null, publicBranding: vi.fn() }));
vi.mock("@/lib/repositories/case-survey-postgres", () => ({ getCaseSurveyForPublic: mocks.survey, submitCaseSurveyResponse: vi.fn() }));

beforeEach(() => vi.resetAllMocks());

describe("public missing-link responses", () => {
    it("returns 404 for a missing form instead of an empty success", async () => {
        mocks.form.mockResolvedValue(null);
        const { GET } = await import("@/app/api/public/forms/[identifier]/route");
        const result = await GET(new Request("http://localhost/api/public/forms/missing"), { params: Promise.resolve({ identifier: "missing" }) });
        expect(result.status).toBe(404);
    });
    it("preserves closed form metadata for the closed-page state", async () => {
        mocks.form.mockResolvedValue({ id: "closed", isActive: false });
        const { GET } = await import("@/app/api/public/forms/[identifier]/route");
        const result = await GET(new Request("http://localhost/api/public/forms/closed"), { params: Promise.resolve({ identifier: "closed" }) });
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({ isActive: false });
    });
    it("returns 404 for a missing survey", async () => {
        mocks.survey.mockResolvedValue(null);
        const { GET } = await import("@/app/api/public/case-surveys/[id]/route");
        const result = await GET(new Request("http://localhost/api/public/case-surveys/3f0c1f3e-6a34-4c53-9d3b-0a4b6a8f1c11"), { params: Promise.resolve({ id: "3f0c1f3e-6a34-4c53-9d3b-0a4b6a8f1c11" }) });
        expect(result.status).toBe(404);
    });
    it("preserves an existing response so the page can show its receipt", async () => {
        mocks.survey.mockResolvedValue({ id: "3f0c1f3e-6a34-4c53-9d3b-0a4b6a8f1c11", respondedAt: "2026-09-12T00:00:00Z", score: 4 });
        const { GET } = await import("@/app/api/public/case-surveys/[id]/route");
        const result = await GET(new Request("http://localhost/api/public/case-surveys/3f0c1f3e-6a34-4c53-9d3b-0a4b6a8f1c11"), { params: Promise.resolve({ id: "3f0c1f3e-6a34-4c53-9d3b-0a4b6a8f1c11" }) });
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({ score: 4 });
    });
});
