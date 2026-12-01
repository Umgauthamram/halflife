import { describe, it, expect } from "vitest";
import { isLikelyReciprocal } from "./normalize.js";

describe("isLikelyReciprocal", () => {
  it("detects reciprocal pairs that differ by more than 10%", () => {
    expect(isLikelyReciprocal(1.18, 0.85)).toBe(true);
    expect(isLikelyReciprocal(0.85, 1.18)).toBe(true);
    expect(isLikelyReciprocal(1.08, 0.92)).toBe(true);
  });

  it("does not flag close pairs near 1.0 that differ by <= 10%", () => {
    expect(isLikelyReciprocal(1.01, 0.99)).toBe(false);
    expect(isLikelyReciprocal(1.0, 1.0)).toBe(false);
    expect(isLikelyReciprocal(1.04, 0.96)).toBe(false);
  });

  it("does not flag unrelated pairs outside tolerance", () => {
    expect(isLikelyReciprocal(1.18, 1.19)).toBe(false);
    expect(isLikelyReciprocal(1.5, 0.85)).toBe(false);
  });

  it("handles zero, negative, NaN, and Infinity safely", () => {
    expect(isLikelyReciprocal(0, 1)).toBe(false);
    expect(isLikelyReciprocal(-1.18, -0.85)).toBe(false);
    expect(isLikelyReciprocal(NaN, 0.85)).toBe(false);
    expect(isLikelyReciprocal(Infinity, 0)).toBe(false);
  });
});
