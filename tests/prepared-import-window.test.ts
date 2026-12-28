import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The window's rows arrive after it opens, so the test gives it its state: open, rows, error, busy.
const state = vi.hoisted(() => ({ values: [] as unknown[] }));
vi.mock("react", async (load) => {
    const react = await load<typeof import("react")>();
    return { ...react, useState: (initial: unknown) => state.values.length ? [state.values.shift(), () => undefined] : react.useState(initial) };
});
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn() }));
vi.mock("@/app/dashboard/settings/components/unsaved-guard", () => ({ UnsavedGuard: () => null }));
vi.mock("@/components/common/standard-dialog", () => ({
    StandardDialog: ({ subtitle, actions, children }: Record<string, React.ReactNode>) => createElement(Fragment, null, subtitle, children, actions),
}));

import { PreparedImportButton, preparedOutcome } from "@/components/imports/prepared-import";
import type { ImportJob } from "@/app/dashboard/settings/integrations/integrations-shared";

const job = { id: "one", filePath: "Fair", status: "PENDING_APPROVAL", preparedBy: "Asha", prepared: { app: "Claude", add: 3, skip: 1, fail: 2 } } as unknown as ImportJob;
const row = (number: number, rest: object = {}) => ({ row: number, isDuplicate: false, notes: [], values: ["Somebody"], ...rest });
const window = (prepared: object) => {
    state.values = [true, { columns: [{ field: "name", label: "Name" }], hiddenColumns: 0, ...prepared }, null, false];
    return renderToStaticMarkup(createElement(PreparedImportButton, { job, onStart: async () => undefined })).replace(/<!-- -->/g, "").replace(/&#x27;/g, "'");
};

describe("the window of a prepared import", () => {
    beforeEach(() => { state.values = []; });

    it("says per row what happens to it, and what starting it sets off", () => {
        const html = window({
            check: { add: 2, skip: 1, fail: 4 },
            rows: [
                row(1, { notes: ["Read as a number from another country"] }),
                row(2, { notes: ["Its phone number is in the CRM already"] }),
                row(3, { isDuplicate: true }),
                ...[4, 5, 6, 7].map((number) => row(number, { problem: "Budget is too high" })),
            ],
        });
        expect(html).toContain("Adds 2 leads. Skips 1 already in the CRM or repeated. 4 can't be imported. 2 rows need a look: see Result. Existing leads don't change.");
        expect(html.match(/Not imported: Budget is too high/g)).toHaveLength(4);
        expect(html).toContain("Read as a number from another country");
        expect(html).toContain("Starting it also runs this workspace’s assignment rules and automations for these leads. They can send messages.");
        expect(html).toContain("Start import of 2 leads");
    });

    it("an import nobody can start says why, and gives no results", () => {
        const html = window({ cannotStart: "The person who prepared it can't import leads any more.", check: { add: 0, skip: 0, fail: 0 }, rows: [row(1)] });
        expect(html).toContain("The person who prepared it can't import leads any more.");
        expect(html).not.toMatch(/Added|Adds|automations/);
        expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Start import<\/button>/);
    });

    it("the list says what was counted when it was prepared", () => {
        expect(preparedOutcome(job)).toBe("Would add 3 leads, skip 1 already in the CRM or repeated, leave out 2 that a duplicate rule refuses");
    });
});
