import { Decimal } from "decimal.js";
import { describe, expect, it } from "vitest";
import { BpsFeeModel, KalshiFeeModel, ZeroFeeModel } from "./fees.js";

describe("ZeroFeeModel", () => {
  it("always charges nothing", () => {
    const m = new ZeroFeeModel();
    expect(m.perShareFee(new Decimal("0.5")).toString()).toBe("0");
    expect(m.perShareFee(new Decimal("0.99")).toString()).toBe("0");
  });
});

describe("BpsFeeModel", () => {
  it("charges bps of notional per share", () => {
    const m = new BpsFeeModel(200); // 2%
    expect(m.perShareFee(new Decimal("0.40")).toString()).toBe("0.008");
    expect(m.perShareFee(new Decimal("0.55")).toString()).toBe("0.011");
  });

  it("zero bps is free", () => {
    expect(new BpsFeeModel(0).perShareFee(new Decimal("0.5")).toString()).toBe("0");
  });

  it("rejects invalid bps", () => {
    expect(() => new BpsFeeModel(-1)).toThrow();
    expect(() => new BpsFeeModel(Number.NaN)).toThrow();
  });
});

describe("KalshiFeeModel", () => {
  it("charges rate * price * (1 - price) per contract", () => {
    const m = new KalshiFeeModel(0.07);
    // 0.07 * 0.55 * 0.45 = 0.017325
    expect(m.perShareFee(new Decimal("0.55")).toString()).toBe("0.017325");
    // symmetric, peaks at 0.5: 0.07 * 0.5 * 0.5 = 0.0175
    expect(m.perShareFee(new Decimal("0.5")).toString()).toBe("0.0175");
  });

  it("vanishes at the price extremes", () => {
    const m = new KalshiFeeModel();
    expect(m.perShareFee(new Decimal("1")).toString()).toBe("0");
    expect(m.perShareFee(new Decimal("0")).toString()).toBe("0");
  });

  it("rejects a negative rate", () => {
    expect(() => new KalshiFeeModel(-0.01)).toThrow();
  });
});
