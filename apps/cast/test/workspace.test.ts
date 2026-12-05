import { expect, it } from "vitest";
import { CAST_KEYS } from "@understudy/ens";

it("resolves @understudy/ens through the workspace", () => {
  expect(CAST_KEYS).toContain("agent-endpoint[mcp]");
});
