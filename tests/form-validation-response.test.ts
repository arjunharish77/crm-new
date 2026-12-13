import { describe, expect, it } from "vitest";
import { FormValidationError } from "@/lib/forms/form-schema";
import { serverError } from "@/lib/server/http";

describe("form answers that break the form's rules (U04)", () => {
  it("are a 400 the renderer can show question by question", async () => {
    const response = serverError("Failed to submit form", new FormValidationError({ email: "Enter Email." }));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "Some answers need fixing.", fieldErrors: { email: "Enter Email." } });
  });
});
