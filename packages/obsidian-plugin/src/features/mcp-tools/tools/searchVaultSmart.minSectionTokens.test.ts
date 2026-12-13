import { describe, expect, test } from "bun:test";
import { searchVaultSmartSchema } from "./searchVaultSmart";

describe("search_vault_smart — minSectionTokens adds no tool surface (r2.1)", () => {
  test("the input schema does not expose the chunking threshold", () => {
    expect(JSON.stringify(searchVaultSmartSchema)).not.toContain(
      "minSectionTokens",
    );
  });
});
