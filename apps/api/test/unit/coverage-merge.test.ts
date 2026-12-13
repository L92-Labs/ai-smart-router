import { describe, expect, it } from "vitest";
import { coverageFailures } from "../../scripts/merge-coverage.mjs";

describe("combined coverage gate", () => {
  it("reports every metric below its threshold", () => {
    const summary = {
      statements: { pct: 81 },
      branches: { pct: 69 },
      functions: { pct: 78 },
      lines: { pct: 82 },
    };
    expect(coverageFailures(summary, {
      statements: 80,
      branches: 70,
      functions: 80,
      lines: 80,
    })).toEqual(["branches 69% < 70%", "functions 78% < 80%"]);
  });
});
