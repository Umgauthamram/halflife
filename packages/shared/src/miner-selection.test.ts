import { describe, it, expect } from "vitest";
import { orderMinersForSampling, parseSamplerMinerOverrides } from "./miner-selection.js";
import type { Miner } from "./types.js";

describe("parseSamplerMinerOverrides", () => {
  it("returns empty object when unset or blank", () => {
    expect(parseSamplerMinerOverrides(undefined)).toEqual({});
    expect(parseSamplerMinerOverrides("")).toEqual({});
    expect(parseSamplerMinerOverrides("   ")).toEqual({});
  });

  it("parses valid per-intent prefer and exclude rules", () => {
    const raw = JSON.stringify({
      FX_NOW_EUR: {
        prefer: ["31009", "774921"],
        exclude: ["31005", "31006"],
      },
    });
    expect(parseSamplerMinerOverrides(raw)).toEqual({
      FX_NOW_EUR: {
        prefer: ["31009", "774921"],
        exclude: ["31005", "31006"],
      },
    });
  });

  it("throws a clear error on invalid JSON", () => {
    expect(() => parseSamplerMinerOverrides("{not-json")).toThrow(
      /Invalid SAMPLER_MINER_OVERRIDES JSON/
    );
  });

  it("throws a clear error on non-object or invalid schema", () => {
    expect(() => parseSamplerMinerOverrides('["31009"]')).toThrow(
      /Invalid SAMPLER_MINER_OVERRIDES/
    );
    expect(() => parseSamplerMinerOverrides('{"FX_NOW_EUR":{"prefer":123}}')).toThrow(
      /Invalid SAMPLER_MINER_OVERRIDES schema/
    );
  });
});

describe("orderMinersForSampling", () => {
  it("drops incompatible, excluded, and cooled-down miners", () => {
    const miners: Miner[] = [
      { id: "m1", mapping: "code", compatible: true },
      { id: "m2", mapping: "code", compatible: false },
      { id: "m3", mapping: "llm", compatible: true },
      { id: "m4", mapping: "code" }, // compatible omitted -> kept
      { id: "m5", mapping: "code", compatible: true },
    ];

    const cooldown = new Map<string, number>([
      ["FX_NOW_EUR:m4", 10_000],
      ["FX_NOW_EUR:m5", 1_000], // expired at nowMs = 5_000
    ]);

    const ordered = orderMinersForSampling(
      miners,
      { FX_NOW_EUR: { exclude: ["m3"] } },
      cooldown,
      "FX_NOW_EUR",
      5_000
    );

    expect(ordered.map((m) => m.id)).toEqual(["m1", "m5"]);
  });

  it("orders prefer (in prefer order), then code-mapped, then remaining, preserving node order inside each group", () => {
    const miners: Miner[] = [
      { id: "llm-1", mapping: "llm" },
      { id: "code-1", mapping: "code" },
      { id: "unknown-1" },
      { id: "pref-b", mapping: "llm" },
      { id: "code-2", mapping: "code" },
      { id: "pref-a", mapping: "code" },
      { id: "llm-2", mapping: "llm" },
    ];

    const ordered = orderMinersForSampling(
      miners,
      { prefer: ["pref-a", "pref-b", "missing-id"] },
      new Set<string>()
    );

    expect(ordered.map((m) => m.id)).toEqual([
      "pref-a",
      "pref-b",
      "code-1",
      "code-2",
      "llm-1",
      "unknown-1",
      "llm-2",
    ]);
  });

  it("skips miners in a Set cooldown", () => {
    const miners: Miner[] = [
      { id: "a", mapping: "code" },
      { id: "b", mapping: "code" },
    ];
    const ordered = orderMinersForSampling(miners, {}, new Set(["a"]));
    expect(ordered.map((m) => m.id)).toEqual(["b"]);
  });
});
