import { describe, expect, it } from "vitest";
import { arbitrageParamsSchema } from "./params.js";

describe("arbitrageParamsSchema — directions", () => {
  it("accepts params without a directions object (both directions default on)", () => {
    const parsed = arbitrageParamsSchema.parse({ minNetEdge: "0.01" });
    expect(parsed.directions).toBeUndefined();
  });

  it("accepts one direction disabled", () => {
    expect(() =>
      arbitrageParamsSchema.parse({ directions: { polymarketNo: false } }),
    ).not.toThrow();
    expect(() =>
      arbitrageParamsSchema.parse({ directions: { polymarketYes: false } }),
    ).not.toThrow();
  });

  it("accepts an empty directions object (both default on)", () => {
    expect(() => arbitrageParamsSchema.parse({ directions: {} })).not.toThrow();
  });

  it("rejects disabling both directions", () => {
    const res = arbitrageParamsSchema.safeParse({
      directions: { polymarketYes: false, polymarketNo: false },
    });
    expect(res.success).toBe(false);
    if (!res.success) {
      expect(res.error.issues[0]?.message).toBe(
        "at least one direction must be enabled",
      );
      expect(res.error.issues[0]?.path).toEqual(["directions"]);
    }
  });
});
