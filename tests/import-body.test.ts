import { describe, expect, it } from "vitest";
import { MAX_IMPORT_BODY_BYTES, readImportBody } from "@/lib/server/import-body";
import { MAX_REQUEST_BYTES } from "@/components/imports/import-mapping";

const send = (body: string) => new Request("http://localhost/api/integrations/csv/jobs", { method: "POST", body });

describe("the body of an import request", () => {
  it("reads a normal import", async () => {
    const { body, refused } = await readImportBody(send(JSON.stringify({ module: "LEAD", rows: [{ a: "1" }] })));
    expect(refused).toBeUndefined();
    expect(body.rows).toHaveLength(1);
  });

  it("refuses a file that is too big, and says what to do", async () => {
    const { refused } = await readImportBody(send(JSON.stringify({ module: "LEAD", rows: ["x".repeat(MAX_IMPORT_BODY_BYTES)] })));
    expect(refused?.status).toBe(413);
    expect((await refused!.json()).message).toMatch(/Split it into smaller files/);
  });

  it("refuses text that isn't an import", async () => {
    for (const body of ["", "not json", "null", "{}", '{"module":"LEAD"}', '{"rows":[]}']) {
      expect((await readImportBody(send(body))).refused?.status).toBe(400);
    }
  });

  it("allows everything the import window itself lets through", () => {
    expect(MAX_IMPORT_BODY_BYTES).toBeGreaterThan(MAX_REQUEST_BYTES);
  });
});
