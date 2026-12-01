import { describe, expect, it } from "vitest";
import {
  sampleIntent,
  reverifyPendingSamples,
  classifyQuoteError,
  computeRoundHeartbeatUpdate,
  MINER_COOLDOWN_MS,
  type SettlementVerifier,
} from "./sampler.js";
import { updateDecayEstimates } from "./decay-estimator.js";
import type { TelegraphClient } from "@half-life/telegraph";

function makeInMemoryDb(initial: Record<string, any[]> = {}) {
  const store: Record<string, any[]> = {
    atlas_samples: [...(initial.atlas_samples || [])],
    atlas_noise_measurements: [...(initial.atlas_noise_measurements || [])],
    atlas_stats: [...(initial.atlas_stats || [])],
    atlas_gaps: [...(initial.atlas_gaps || [])],
    sampler_locks: [...(initial.sampler_locks || [])],
    budget_counters: [...(initial.budget_counters || [])],
  };

  return {
    store,
    collection(name: string) {
      if (!store[name]) store[name] = [];
      const rows = store[name];
      return {
        async findOne(filter: any = {}) {
          return (
            rows.find((r) =>
              Object.entries(filter).every(([k, v]) => r[k] === v)
            ) || null
          );
        },
        async findOneAndUpdate(_filter: any, update: any) {
          const doc = { _id: `${name}_lock`, ...(update?.$set || {}) };
          rows.push(doc);
          return doc;
        },
        async deleteOne() {
          return { deletedCount: 1 };
        },
        async insertOne(doc: any) {
          const inserted = { _id: `${name}_${rows.length + 1}`, ...doc };
          rows.push(inserted);
          return { insertedId: inserted._id };
        },
        async updateOne(filter: any, update: any) {
          if (name === "budget_counters" && update?.$inc) {
            rows.push({ ...filter, ...update.$inc });
            return { modifiedCount: 1, upsertedCount: 0 };
          }
          const target = rows.find((r) => (filter._id ? r._id === filter._id : true));
          if (target && update?.$set) {
            Object.assign(target, update.$set);
            return { modifiedCount: 1, upsertedCount: 0 };
          }
          return { modifiedCount: 0, upsertedCount: 0 };
        },
        async countDocuments(filter: any = {}) {
          return rows.filter((r) =>
            Object.entries(filter).every(([k, v]) => r[k] === v)
          ).length;
        },
        find(filter: any = {}) {
          const filtered = rows.filter((r) => {
            if (filter.intent && r.intent !== filter.intent) return false;
            if (filter.source && r.source !== filter.source) return false;
            if (filter.verification && r.verification !== filter.verification) return false;
            return true;
          });
          return {
            sort: () => ({
              limit: (n: number) => ({
                toArray: async () => filtered.slice(0, n),
              }),
            }),
          };
        },
      };
    },
  } as any;
}

function makeStubClient(askImpl: (req: any) => Promise<any>): TelegraphClient {
  return {
    source: "live",
    async listIntents() {
      return ["FX_NOW_EUR"];
    },
    async listMiners() {
      return [
        { id: "31001", name: "miner-1", address: "0x1111111111111111111111111111111111111111", rank: 1 },
        { id: "31002", name: "miner-2", address: "0x2222222222222222222222222222222222222222", rank: 2 },
      ];
    },
    async quote() {
      return {
        priceUsdc: 0.01,
        payTo: "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
        asset: "0xcc194e1a843B658526D0D5C431f670028582Ae17",
        network: "eip155:11155111",
        amountRaw: 10000n,
        resource: "https://node.example/ask",
      };
    },
    ask: askImpl,
  };
}

const DEFAULT_POLICY = { perAskCapUsdc: 0.05, dailyCapUsdc: 10, stakeDefault: 100 };

describe("Sampler on-chain verification & re-verification", () => {
  it("verified tx marks sample confirmed and records noise measurement", async () => {
    const db = makeInMemoryDb();
    const client = makeStubClient(async (req) => ({
      minerId: req.minerId,
      minerAddress: "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
      minerRank: 1,
      priceUsdc: 0.01,
      txHash: `0x${req.minerId.padEnd(64, "a")}`,
      signalHash: "0xsig",
      answer: { pair: "EUR/USD", rate: req.minerId === "31001" ? 1.08 : 1.09, timestamp: 1730700000 },
      askedAt: new Date(),
      answeredAt: new Date(),
      latencyMs: 120,
      outcome: "paid",
      source: "live",
      // Even if receipt omits or lies about verification, verifier controls it
      payTo: "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
      amountRaw: 10000n,
      asset: "0xcc194e1a843B658526D0D5C431f670028582Ae17",
      payer: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    }));

    const verifyTx: SettlementVerifier = async () => ({
      verified: true,
      status: "confirmed",
      detail: "Confirmed on Sepolia",
    });

    const res = await sampleIntent(db, client, "FX_NOW_EUR", "system_sampler", DEFAULT_POLICY, {
      verifyTx,
      now: () => new Date("2026-11-28T00:00:00Z"),
    });

    expect(res.samplesCount).toBe(2);
    expect(db.store.atlas_samples).toHaveLength(2);
    expect(db.store.atlas_samples[0].verification).toBe("confirmed");
    expect(db.store.atlas_samples[1].verification).toBe("confirmed");
    expect(db.store.atlas_noise_measurements).toHaveLength(1);
  });

  it("mismatch marks sample failed and excludes from noise floor", async () => {
    const db = makeInMemoryDb();
    const client = makeStubClient(async (req) => ({
      minerId: req.minerId,
      minerAddress: "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
      minerRank: 1,
      priceUsdc: 0.01,
      txHash: "0x" + "b".repeat(64),
      signalHash: "0xsig",
      answer: { pair: "EUR/USD", rate: 1.085, timestamp: 1730700000 },
      askedAt: new Date(),
      answeredAt: new Date(),
      outcome: "paid",
      source: "live",
    }));

    const verifyTx: SettlementVerifier = async () => ({
      verified: false,
      status: "failed",
      detail: "Transfer amount mismatch",
    });

    const res = await sampleIntent(db, client, "FX_NOW_EUR", "system_sampler", DEFAULT_POLICY, {
      verifyTx,
    });

    expect(res.samplesCount).toBe(0);
    expect(db.store.atlas_samples).toHaveLength(2);
    expect(db.store.atlas_samples[0].verification).toBe("failed");
    expect(db.store.atlas_noise_measurements).toHaveLength(0);
  });

  it("RPC error marks sample unverified and excludes from noise floor", async () => {
    const db = makeInMemoryDb();
    const client = makeStubClient(async (req) => ({
      minerId: req.minerId,
      minerAddress: "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
      minerRank: 1,
      priceUsdc: 0.01,
      txHash: "0x" + "c".repeat(64),
      signalHash: "0xsig",
      answer: { pair: "EUR/USD", rate: 1.085, timestamp: 1730700000 },
      askedAt: new Date(),
      answeredAt: new Date(),
      outcome: "paid",
      source: "live",
      // Must NOT trust receipt.verification="confirmed" without verifier succeeding
      verification: "confirmed",
    }));

    const verifyTx: SettlementVerifier = async () => {
      throw new Error("Sepolia RPC timeout");
    };

    const res = await sampleIntent(db, client, "FX_NOW_EUR", "system_sampler", DEFAULT_POLICY, {
      verifyTx,
    });

    expect(res.samplesCount).toBe(0);
    expect(db.store.atlas_samples).toHaveLength(2);
    expect(db.store.atlas_samples[0].verification).toBe("unverified");
    expect(db.store.atlas_noise_measurements).toHaveLength(0);
  });

  it("reverifyPendingSamples promotes old unverified sample and skips too-new samples", async () => {
    const now = new Date("2026-11-28T12:00:00Z");
    const db = makeInMemoryDb({
      atlas_samples: [
        {
          _id: "old_unverified",
          source: "live",
          verification: "unverified",
          txHash: "0x" + "1".repeat(64),
          ts: new Date(now.getTime() - 5 * 60 * 1000), // 5 min old
          priceUsdc: 0.01,
        },
        {
          _id: "new_unverified",
          source: "live",
          verification: "unverified",
          txHash: "0x" + "2".repeat(64),
          ts: new Date(now.getTime() - 30 * 1000), // 30s old (< 2 min)
          priceUsdc: 0.01,
        },
      ],
    });

    const seenHashes: string[] = [];
    const verifyTx: SettlementVerifier = async (txHash) => {
      seenHashes.push(txHash);
      return { verified: true, status: "confirmed", detail: "Confirmed" };
    };

    const res = await reverifyPendingSamples(db, { verifyTx, now: () => now });
    expect(res.checked).toBe(1);
    expect(res.confirmed).toBe(1);
    expect(seenHashes).toEqual(["0x" + "1".repeat(64)]);
    expect(db.store.atlas_samples[0].verification).toBe("confirmed");
    expect(db.store.atlas_samples[1].verification).toBe("unverified");
  });

  it("does not write unusable, failed, blocked, or free outcomes to atlas_samples", async () => {
    const db = makeInMemoryDb();
    let callIdx = 0;
    const client = makeStubClient(async (req) => {
      callIdx += 1;
      if (req.minerId === "31001") {
        // Unusable answer (null rate) even if outcome paid
        return {
          minerId: req.minerId,
          minerAddress: "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
          minerRank: 1,
          priceUsdc: 0.01,
          txHash: "0x" + "d".repeat(64),
          signalHash: "0xsig",
          answer: { invalid: true },
          askedAt: new Date(),
          answeredAt: new Date(),
          outcome: "paid",
          source: "live",
        };
      }
      // Failed / free / blocked outcomes
      const modes = [
        { outcome: "failed", free: false, answer: { pair: "EUR/USD", rate: 1.08 } },
        { outcome: "blocked", free: false, answer: { pair: "EUR/USD", rate: 1.08 } },
        { outcome: "paid", free: true, answer: { pair: "EUR/USD", rate: 1.08 } },
      ];
      const chosen = modes[(callIdx - 2) % modes.length];
      return {
        minerId: req.minerId,
        minerAddress: "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
        minerRank: 2,
        priceUsdc: chosen.free ? 0 : 0.01,
        txHash: "",
        signalHash: "",
        askedAt: new Date(),
        answeredAt: new Date(),
        source: "live",
        ...chosen,
      };
    });

    const verifyTx: SettlementVerifier = async () => ({
      verified: true,
      status: "confirmed",
      detail: "ok",
    });

    // Run 3 rounds to cover unusable + failed + blocked + free
    await sampleIntent(db, client, "FX_NOW_EUR", "system_sampler", DEFAULT_POLICY, { verifyTx });
    await sampleIntent(db, client, "FX_NOW_EUR", "system_sampler", DEFAULT_POLICY, { verifyTx });
    await sampleIntent(db, client, "FX_NOW_EUR", "system_sampler", DEFAULT_POLICY, { verifyTx });

    expect(db.store.atlas_samples).toHaveLength(0);
  });

  it("decay estimator ignores unverified and failed rows", async () => {
    const now = Date.now();
    const unverifiedAndFailed = [
      ...Array.from({ length: 35 }, (_, i) => ({
        intent: "FX_NOW_EUR",
        source: "live",
        verification: i % 2 === 0 ? "unverified" : "failed",
        valueNorm: 1.08 + i * 0.001,
        minerId: "31001",
        ts: new Date(now - i * 3600 * 1000),
      })),
    ];

    // Mock DB returning unverified/failed rows to verify JS-level filtering too
    const mockDb: any = {
      collection: (name: string) => ({
        find: () => ({
          sort: () => ({
            limit: () => ({
              toArray: async () => (name === "atlas_samples" ? unverifiedAndFailed : []),
            }),
          }),
        }),
        updateOne: async () => ({ modifiedCount: 1 }),
      }),
    };

    const stats = await updateDecayEstimates(mockDb, "FX_NOW_EUR");
    expect(stats).not.toBeNull();
    expect(stats!.sampleCount).toBe(0);
    expect(stats!.calibrated).toBe(false);
    expect(stats!.statusLabel).toBe("prior (not measured)");
  });

  it("uses Telegraph v3 params (currency for FX_NOW_EUR, name for SANCTIONS) and falls through incompatible miners", async () => {
    const db = makeInMemoryDb();
    const quotedCalls: Array<{ intent: string; minerId?: string; params: Record<string, unknown> }> = [];

    const multiMinerClient: TelegraphClient = {
      source: "live",
      async listIntents() {
        return ["FX_NOW_EUR", "SANCTIONS_SCREENING_MATCH_GENERAL"];
      },
      async listMiners() {
        return [
          { id: "bad_network", name: "m0", address: "0x1", rank: 1 },
          { id: "bad_503", name: "m1", address: "0x2", rank: 2 },
          { id: "good_1", name: "m2", address: "0x3", rank: 3 },
          { id: "good_2", name: "m3", address: "0x4", rank: 4 },
        ];
      },
      async quote(req) {
        quotedCalls.push({ intent: req.intent, minerId: req.minerId, params: req.params });
        if (req.minerId === "bad_network") {
          throw new Error("No compatible exact payment option found for eip155:11155111");
        }
        if (req.minerId === "bad_503") {
          throw new Error("Telegraph quote failed with status 503");
        }
        return {
          priceUsdc: 0.01,
          payTo: "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
          asset: "0xcc194e1a843B658526D0D5C431f670028582Ae17",
          network: "eip155:11155111",
          amountRaw: 10000n,
          resource: "https://node.example/ask",
        };
      },
      async ask(req) {
        return {
          minerId: req.minerId || "good",
          minerAddress: "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
          minerRank: 1,
          priceUsdc: 0.01,
          txHash: "0x" + "e".repeat(64),
          signalHash: "0xsig",
          answer:
            req.intent === "FX_NOW_EUR"
              ? { rate: 1.085, pair: "EUR/USD" }
              : { name: "Acme International", matched: false, matchScore: 0.1 },
          askedAt: new Date(),
          answeredAt: new Date(),
          outcome: "paid",
          source: "live",
        };
      },
    };

    const verifyTx: SettlementVerifier = async () => ({
      verified: true,
      status: "confirmed",
      detail: "ok",
    });

    const fxRes = await sampleIntent(db, multiMinerClient, "FX_NOW_EUR", "system_sampler", DEFAULT_POLICY, {
      verifyTx,
    });
    expect(fxRes.samplesCount).toBe(2);
    expect(quotedCalls.filter((c) => c.intent === "FX_NOW_EUR").every((c) => c.params.currency === "EUR" && !("pair" in c.params))).toBe(true);

    const sanctionsRes = await sampleIntent(
      db,
      multiMinerClient,
      "SANCTIONS_SCREENING_MATCH_GENERAL",
      "system_sampler",
      DEFAULT_POLICY,
      { verifyTx }
    );
    expect(sanctionsRes.samplesCount).toBe(2);
    expect(
      quotedCalls
        .filter((c) => c.intent === "SANCTIONS_SCREENING_MATCH_GENERAL")
        .every((c) => c.params.name === "Acme International" && !("entity" in c.params))
    ).toBe(true);
  });

  it("classifies production quote error strings accurately", () => {
    expect(classifyQuoteError(new Error("Payment destination '0xabc' is not in allowlist"))).toBe("allowlist");
    expect(
      classifyQuoteError(
        new Error(
          'Telegraph quote failed with status 503: {"error":"no_compatible_miner","intent":"WEATHER_CHECK_TEMPERATURE"}'
        )
      )
    ).toBe("no_compatible_miner");
    expect(classifyQuoteError(new Error("No compatible exact payment option found for eip155:84532"))).toBe(
      "network_option_missing"
    );
    expect(classifyQuoteError(new Error("Payment token '0x123' is not configured USDC (0x456)"))).toBe("asset");
    expect(classifyQuoteError(new Error("Required payment 60000 micro-USDC exceeds per-ask cap 50000"))).toBe("cap");
    expect(classifyQuoteError(new Error("Telegraph quote failed with status 502: Bad Gateway"))).toBe("http_5xx");
    const timeoutErr = new Error("The operation was aborted due to timeout");
    timeoutErr.name = "TimeoutError";
    expect(classifyQuoteError(timeoutErr)).toBe("timeout");
    expect(classifyQuoteError(new Error("Unexpected socket hang up"))).toBe("other");
  });

  it("caps quote attempts at 8 miners per round and cools down no_compatible_miner for 60 minutes", async () => {
    const db = makeInMemoryDb();
    const cooldownMap = new Map<string, number>();
    const quotedIds: string[] = [];

    const client: TelegraphClient = {
      source: "live",
      async listIntents() {
        return ["FX_NOW_EUR"];
      },
      async listMiners() {
        return Array.from({ length: 12 }, (_, i) => ({
          id: `m${i + 1}`,
          name: `miner-${i + 1}`,
          address: "0x1",
          rank: i + 1,
        }));
      },
      async quote(req) {
        quotedIds.push(req.minerId || "");
        if (req.minerId === "m1") {
          throw new Error('Telegraph quote failed with status 503: {"error":"no_compatible_miner"}');
        }
        throw new Error("No compatible exact payment option found for eip155:84532");
      },
      async ask() {
        throw new Error("should not be called");
      },
    };

    const t0 = new Date("2026-11-29T10:00:00Z");
    const res1 = await sampleIntent(db, client, "FX_NOW_EUR", "system_sampler", DEFAULT_POLICY, {
      now: () => t0,
      cooldownMap,
    });
    expect(quotedIds).toHaveLength(8);
    expect(res1.quotedCount).toBe(0);
    expect(res1.quoteFailuresByReason).toEqual({
      no_compatible_miner: 1,
      network_option_missing: 7,
    });

    // 30 minutes later: m1 is skipped via cooldown, m9 enters the top-8 eligible list
    quotedIds.length = 0;
    const t30 = new Date(t0.getTime() + 30 * 60 * 1000);
    await sampleIntent(db, client, "FX_NOW_EUR", "system_sampler", DEFAULT_POLICY, {
      now: () => t30,
      cooldownMap,
    });
    expect(quotedIds).not.toContain("m1");
    expect(quotedIds).toContain("m9");

    // 61 minutes later: m1 cooldown expired and m1 is retried
    quotedIds.length = 0;
    const t61 = new Date(t0.getTime() + MINER_COOLDOWN_MS + 60_000);
    await sampleIntent(db, client, "FX_NOW_EUR", "system_sampler", DEFAULT_POLICY, {
      now: () => t61,
      cooldownMap,
    });
    expect(quotedIds[0]).toBe("m1");
  });

  it("updates heartbeat consecutiveFailures and lastError across failing and succeeding rounds", () => {
    const t1 = new Date("2026-11-29T10:00:00Z");
    const failedRound = computeRoundHeartbeatUpdate(
      { consecutiveFailures: 1, lastSuccessAt: null },
      [
        {
          intent: "FX_NOW_EUR",
          quotedCount: 0,
          samplesCount: 0,
          quoteFailuresByReason: { no_compatible_miner: 2, network_option_missing: 6 },
        },
      ],
      t1
    );
    expect(failedRound.consecutiveFailures).toBe(2);
    expect(failedRound.lastError).toBe("no_compatible_miner=2, network_option_missing=6");
    expect(failedRound.quoteFailuresByReason).toEqual({
      no_compatible_miner: 2,
      network_option_missing: 6,
    });

    const t2 = new Date("2026-11-29T10:10:00Z");
    const recoveredRound = computeRoundHeartbeatUpdate(
      { consecutiveFailures: failedRound.consecutiveFailures, lastSuccessAt: null },
      [
        {
          intent: "FX_NOW_EUR",
          quotedCount: 2,
          samplesCount: 2,
          quoteFailuresByReason: {},
        },
      ],
      t2
    );
    expect(recoveredRound.consecutiveFailures).toBe(0);
    expect(recoveredRound.lastError).toBeNull();
    expect(recoveredRound.lastSuccessAt).toEqual(t2);
  });

  it("flags reciprocal FX answers as unit_mismatch with valueNorm null and excludes them from dataset and estimator", async () => {
    const db = makeInMemoryDb();
    const t = new Date("2026-11-29T12:00:00Z");
    const confirmedVerifier: SettlementVerifier = async () => ({
      verified: true,
      status: "confirmed",
      detail: "Confirmed in test",
    });

    const client: TelegraphClient = {
      source: "live",
      async listIntents() {
        return ["FX_NOW_EUR"];
      },
      async listMiners() {
        return [
          { id: "31001", mapping: "code", compatible: true },
          { id: "31002", mapping: "code", compatible: true },
        ];
      },
      async quote(req) {
        return {
          minerId: req.minerId || "31001",
          priceUsdc: 0.01,
          amountRaw: 10000n,
          asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
          payTo: "0xC0A3FB6d3F1f4B54617d29ffbdA4663Af5F96e2e",
          network: "eip155:84532",
          resource: `/engine/v1/ask/${req.minerId || "31001"}`,
          requestId: req.requestId || "req",
        };
      },
      async ask(req) {
        return {
          minerId: req.minerId || "31001",
          minerAddress: "0xminer",
          minerRank: 1,
          askedAt: t,
          answeredAt: t,
          answer: req.minerId === "31001" ? { rate: 1.18 } : { rate: 0.85 },
          priceUsdc: 0.01,
          latencyMs: 50,
          txHash: `0xtx_${req.minerId}`,
          receiptHash: `0xrec_${req.minerId}`,
          signalHash: `0xsig_${req.minerId}`,
          payer: "0x62D1504960F4F854A25B61649C5f06a9B12BDfc6",
          outcome: "paid",
        };
      },
    };

    const res = await sampleIntent(
      db,
      client,
      "FX_NOW_EUR",
      "system_sampler",
      { perAskCapUsdc: 0.05, dailyCapUsdc: 10, stakeDefault: 100 },
      { verifyTx: confirmedVerifier, now: () => t, chainId: 84532 }
    );

    expect(res.unitMismatch).toBe(true);
    expect(res.samplesCount).toBe(0);
    expect(db.store.atlas_samples).toHaveLength(2);
    for (const row of db.store.atlas_samples) {
      expect(row.outcomeState).toBe("unit_mismatch");
      expect(row.valueNorm).toBeNull();
      expect(row.minerMapping).toBe("code");
    }
    expect(db.store.atlas_noise_measurements).toHaveLength(0);
    const stats = await updateDecayEstimates(db, "FX_NOW_EUR");
    expect(stats?.sampleCount).toBe(0);
    expect(stats?.calibrated).toBe(false);

    const hb = computeRoundHeartbeatUpdate(
      { consecutiveFailures: 0, lastSuccessAt: null, unitMismatches: { FX_NOW_EUR: 1 } },
      [
        {
          intent: "FX_NOW_EUR",
          quotedCount: res.quotedCount,
          samplesCount: res.samplesCount,
          quoteFailuresByReason: res.quoteFailuresByReason,
          unitMismatch: res.unitMismatch,
        },
      ],
      t
    );
    expect(hb.unitMismatches).toEqual({ FX_NOW_EUR: 2 });
  });
});
