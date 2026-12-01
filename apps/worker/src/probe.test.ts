import { describe, it, expect, vi } from "vitest";
import type { TelegraphClient } from "@half-life/telegraph";
import {
  parseProbeArgs,
  checkProbeTotalCostCap,
  formatProbeResults,
  runProbe,
  PROBE_TOTAL_CAP_USDC,
} from "./probe.js";

describe("probe-miners", () => {
  it("parses --intent, --miners, and optional --buy arguments", () => {
    expect(
      parseProbeArgs(["--intent", "FX_NOW_EUR", "--miners", "31009, 774921,31001"])
    ).toEqual({
      intent: "FX_NOW_EUR",
      miners: ["31009", "774921", "31001"],
      buy: false,
    });

    expect(
      parseProbeArgs(["--intent=WEATHER_CHECK_TEMPERATURE", "--miners=31001", "--buy"])
    ).toEqual({
      intent: "WEATHER_CHECK_TEMPERATURE",
      miners: ["31001"],
      buy: true,
    });

    expect(() => parseProbeArgs(["--miners", "31001"])).toThrow(/Missing --intent/);
    expect(() => parseProbeArgs(["--intent", "FX_NOW_EUR"])).toThrow(/Missing or empty --miners/);
  });

  it("enforces the 0.10 USDC total-cost guard before purchasing", async () => {
    expect(
      checkProbeTotalCostCap([
        { minerId: "m1", priceUsdc: 0.02 },
        { minerId: "m2", priceUsdc: 0.02 },
        { minerId: "m3", priceUsdc: 0.02 },
        { minerId: "m4", priceUsdc: 0.02 },
        { minerId: "m5", priceUsdc: 0.02 },
      ]).allowed
    ).toBe(true);

    const over = checkProbeTotalCostCap([
      { minerId: "m1", priceUsdc: 0.02 },
      { minerId: "m2", priceUsdc: 0.02 },
      { minerId: "m3", priceUsdc: 0.02 },
      { minerId: "m4", priceUsdc: 0.02 },
      { minerId: "m5", priceUsdc: 0.02 },
      { minerId: "m6", priceUsdc: 0.02 },
    ]);
    expect(over.allowed).toBe(false);
    expect(over.totalUsdc).toBeCloseTo(0.12, 6);

    const askSpy = vi.fn();
    const stubClient: TelegraphClient = {
      source: "live",
      async listIntents() {
        return ["FX_NOW_EUR"];
      },
      async listMiners() {
        return [];
      },
      async quote(req) {
        return {
          minerId: req.minerId || "m1",
          priceUsdc: 0.02,
          amountRaw: 20000n,
          asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
          payTo: "0xC0A3FB6d3F1f4B54617d29ffbdA4663Af5F96e2e",
          network: "eip155:84532",
          resource: `/engine/v1/ask/${req.minerId}`,
          requestId: req.requestId || "req",
        };
      },
      ask: askSpy,
    };

    await expect(
      runProbe({
        intent: "FX_NOW_EUR",
        miners: ["m1", "m2", "m3", "m4", "m5", "m6"],
        buy: true,
        client: stubClient,
      })
    ).rejects.toThrow(new RegExp(`exceeds \\$${PROBE_TOTAL_CAP_USDC.toFixed(2)} USDC`));

    expect(askSpy).not.toHaveBeenCalled();
  });

  it("formats quote-only and --buy output with a stub client and writes only to probe_runs", async () => {
    const t = new Date("2026-12-01T14:00:00Z");
    const insertedCollections: Array<{ name: string; doc: any }> = [];
    const writtenFiles: Array<{ filePath: string; data: string }> = [];

    const mockDb = {
      collection(name: string) {
        return {
          async insertOne(doc: any) {
            insertedCollections.push({ name, doc });
            return { insertedId: "probe_1" };
          },
        };
      },
    } as any;

    const stubClient: TelegraphClient = {
      source: "live",
      async listIntents() {
        return ["FX_NOW_EUR"];
      },
      async listMiners() {
        return [];
      },
      async quote(req) {
        if (req.minerId === "bad") {
          throw new Error("no_compatible_miner");
        }
        return {
          minerId: req.minerId || "31009",
          priceUsdc: 0.01,
          amountRaw: 10000n,
          asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
          payTo: "0xC0A3FB6d3F1f4B54617d29ffbdA4663Af5F96e2e",
          network: "eip155:84532",
          resource: `/engine/v1/ask/${req.minerId}`,
          requestId: req.requestId || "req",
        };
      },
      async ask(req) {
        return {
          minerId: req.minerId || "31009",
          minerAddress: "0xminer",
          minerRank: 1,
          askedAt: t,
          answeredAt: t,
          answer: { rate: 1.0842 },
          priceUsdc: 0.01,
          latencyMs: 120,
          txHash: "0xabc123",
          receiptHash: "0xrec",
          signalHash: "0xsig",
          payer: "0xpayer",
          outcome: "paid",
        };
      },
    };

    const quoteRes = await runProbe({
      intent: "FX_NOW_EUR",
      miners: ["31009", "bad"],
      buy: false,
      client: stubClient,
      now: () => t,
    });
    const quoteText = formatProbeResults(quoteRes.results, false);
    expect(quoteText).toContain("31009 | $0.0100 | 0xC0A3FB6d3F1f4B54617d29ffbdA4663Af5F96e2e | eip155:84532 | quoted");
    expect(quoteText).toContain("bad | - | - | - | quote_failed (no_compatible_miner)");

    const buyRes = await runProbe({
      intent: "FX_NOW_EUR",
      miners: ["31009"],
      buy: true,
      client: stubClient,
      verifyTx: async () => ({
        verified: true,
        status: "confirmed",
        detail: "ok",
      }),
      db: mockDb,
      writeEvidenceFile: (filePath, data) => {
        writtenFiles.push({ filePath, data });
      },
      now: () => t,
      chainId: 84532,
    });

    const buyText = formatProbeResults(buyRes.results, true);
    expect(buyText).toContain('31009 | $0.0100 | 120ms | {"rate":1.0842} | 1.0842 | 0xabc123 | confirmed');

    expect(insertedCollections).toHaveLength(1);
    expect(insertedCollections[0].name).toBe("probe_runs");
    expect(insertedCollections[0].doc.source).toBe("probe");
    expect(writtenFiles).toHaveLength(1);
    expect(writtenFiles[0].filePath).toMatch(/docs[\\/]evidence[\\/]probe-2026-12-01/);
  });
});
