import type { Db } from "mongodb";
import type { TelegraphClient } from "@half-life/telegraph";
import {
  verifySettlementTx,
  createChainClient,
  type ExpectedSettlement,
  type VerificationResult,
} from "@half-life/chain";
import type { Hash } from "viem";
import { reserveBudget, releaseBudget, BudgetCapError } from "./budget.js";
import {
  normalizeAnswerValue,
  isLikelyReciprocal,
  getConfiguredChainId,
  orderMinersForSampling,
  parseSamplerMinerOverrides,
  type AgentPolicy,
  type MinerOverridesMap,
} from "@half-life/shared";
import { updateDecayEstimates } from "./decay-estimator.js";

export { normalizeAnswerValue };

const DEFAULT_USDC_ADDRESS = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const DEFAULT_TELEGRAPH_CONTRACT = "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b";

export type SettlementVerifier = (
  txHash: Hash,
  expected: ExpectedSettlement
) => Promise<VerificationResult>;

export type QuoteFailureClass =
  | "allowlist"
  | "asset"
  | "network_option_missing"
  | "cap"
  | "no_compatible_miner"
  | "http_5xx"
  | "timeout"
  | "other";

export const MINER_COOLDOWN_MS = 60 * 60 * 1000; // 60 minutes
export const MAX_MINERS_PER_INTENT_ROUND = 8;

const defaultMinerCooldowns = new Map<string, number>();

export function classifyQuoteError(err: unknown): QuoteFailureClass {
  const msg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  if (/not in allowlist|allowlist/i.test(msg)) return "allowlist";
  if (/not configured USDC|payment token/i.test(msg)) return "asset";
  if (/No compatible exact payment option/i.test(msg)) return "network_option_missing";
  if (/exceeds per-ask cap/i.test(msg)) return "cap";
  if (/no_compatible_miner/i.test(msg)) return "no_compatible_miner";
  if (/status 5\d\d|HTTP 5\d\d|\b50[0-9]\b/i.test(msg)) return "http_5xx";
  if (/timeout|timed out|AbortError|ETIMEDOUT/i.test(msg) || name === "TimeoutError" || name === "AbortError") {
    return "timeout";
  }
  return "other";
}

export interface SamplerDependencies {
  verifyTx?: SettlementVerifier;
  now?: () => Date;
  chainId?: number;
  cooldownMap?: Map<string, number>;
  minerOverrides?: MinerOverridesMap;
}

export interface RoundIntentOutcome {
  intent: string;
  quotedCount: number;
  samplesCount: number;
  quoteFailuresByReason: Partial<Record<QuoteFailureClass, number>>;
  unitMismatch?: boolean;
}

export function computeRoundHeartbeatUpdate(
  prev: {
    consecutiveFailures: number;
    lastSuccessAt: Date | null;
    unitMismatches?: Record<string, number>;
  },
  roundResults: RoundIntentOutcome[],
  now: Date
): {
  consecutiveFailures: number;
  lastSuccessAt: Date | null;
  lastError: string | null;
  quoteFailuresByReason: Record<string, number>;
  unitMismatches: Record<string, number>;
} {
  const quoteFailuresByReason: Record<string, number> = {};
  const unitMismatches: Record<string, number> = { ...(prev.unitMismatches || {}) };
  for (const r of roundResults) {
    for (const [cls, count] of Object.entries(r.quoteFailuresByReason || {})) {
      if (typeof count === "number" && count > 0) {
        quoteFailuresByReason[cls] = (quoteFailuresByReason[cls] || 0) + count;
      }
    }
    if (r.unitMismatch) {
      unitMismatches[r.intent] = (unitMismatches[r.intent] || 0) + 1;
    }
  }

  const anyIntentSucceeded = roundResults.some((r) => r.samplesCount > 0 || r.quotedCount > 0);
  const anyIntentZeroQuoted = roundResults.some((r) => r.quotedCount === 0);

  if (anyIntentSucceeded) {
    return {
      consecutiveFailures: 0,
      lastSuccessAt: now,
      lastError: null,
      quoteFailuresByReason,
      unitMismatches,
    };
  }

  if (anyIntentZeroQuoted) {
    const summaryParts = Object.entries(quoteFailuresByReason).map(([cls, count]) => `${cls}=${count}`);
    const lastError =
      summaryParts.length > 0 ? summaryParts.join(", ") : "no_quoted_miners=0";
    return {
      consecutiveFailures: prev.consecutiveFailures + 1,
      lastSuccessAt: prev.lastSuccessAt,
      lastError,
      quoteFailuresByReason,
      unitMismatches,
    };
  }

  return {
    consecutiveFailures: prev.consecutiveFailures,
    lastSuccessAt: prev.lastSuccessAt,
    lastError: null,
    quoteFailuresByReason,
    unitMismatches,
  };
}

export function createDefaultSettlementVerifier(
  chainId: number = getConfiguredChainId()
): SettlementVerifier {
  const rpcUrl =
    chainId === 84532
      ? process.env.BASE_SEPOLIA_RPC_URL?.trim() || "https://sepolia.base.org"
      : process.env.SEPOLIA_RPC_URL?.trim() || "https://rpc.sepolia.org";
  const client = createChainClient(chainId, rpcUrl);
  return (txHash: Hash, expected: ExpectedSettlement) =>
    verifySettlementTx(client, txHash, expected);
}

export async function verifySampleSettlement(
  txHash: string | undefined,
  expected: ExpectedSettlement,
  verifyTx: SettlementVerifier
): Promise<{ verification: "confirmed" | "failed" | "unverified"; verifiedAt?: Date; verifyDetail?: string }> {
  if (!txHash || !txHash.startsWith("0x")) {
    return { verification: "unverified" };
  }
  try {
    const res = await verifyTx(txHash as Hash, expected);
    if (res.verified) {
      return {
        verification: "confirmed",
        verifiedAt: new Date(),
        verifyDetail: res.detail,
      };
    }
    if (res.status === "failed") {
      return {
        verification: "failed",
        verifiedAt: new Date(),
        verifyDetail: res.detail,
      };
    }
    return {
      verification: "unverified",
      verifyDetail: res.detail,
    };
  } catch {
    return { verification: "unverified" };
  }
}

/**
 * Re-verifies up to 20 unverified live samples whose txHash is present and ts is older than 2 minutes.
 */
export async function reverifyPendingSamples(
  db: Db,
  deps: SamplerDependencies = {}
): Promise<{ checked: number; confirmed: number; failed: number; stillUnverified: number }> {
  const now = deps.now ? deps.now() : new Date();
  const cutoff = new Date(now.getTime() - 2 * 60 * 1000);
  const verifyTx = deps.verifyTx ?? createDefaultSettlementVerifier();

  const rawCandidates = await db
    .collection("atlas_samples")
    .find({
      source: "live",
      verification: "unverified",
      txHash: { $exists: true, $ne: "" },
      ts: { $lt: cutoff },
    })
    .sort({ ts: 1 })
    .limit(20)
    .toArray();

  // Defense-in-depth JS filter so in-memory test DBs behave identically to MongoDB
  const candidates = rawCandidates
    .filter(
      (s) =>
        s.source === "live" &&
        s.verification === "unverified" &&
        typeof s.txHash === "string" &&
        s.txHash.startsWith("0x") &&
        new Date(s.ts).getTime() < cutoff.getTime()
    )
    .slice(0, 20);

  let confirmed = 0;
  let failed = 0;
  let stillUnverified = 0;

  for (const sample of candidates) {
    const expected: ExpectedSettlement = {
      usdc: sample.asset || process.env.USDC_ADDRESS || DEFAULT_USDC_ADDRESS,
      payer: sample.payer,
      payTo: sample.payTo || process.env.TELEGRAPH_CONTRACT || DEFAULT_TELEGRAPH_CONTRACT,
      amountRaw:
        sample.amountRaw !== undefined && sample.amountRaw !== null
          ? BigInt(sample.amountRaw)
          : BigInt(Math.round((Number(sample.priceUsdc) || 0) * 1e6)),
    };

    const result = await verifySampleSettlement(sample.txHash, expected, verifyTx);
    if (result.verification === "confirmed") {
      confirmed += 1;
      await db.collection("atlas_samples").updateOne(
        { _id: sample._id },
        {
          $set: {
            verification: "confirmed",
            verifiedAt: result.verifiedAt || now,
            verifyDetail: result.verifyDetail,
          },
        }
      );
    } else if (result.verification === "failed") {
      failed += 1;
      await db.collection("atlas_samples").updateOne(
        { _id: sample._id },
        {
          $set: {
            verification: "failed",
            verifiedAt: result.verifiedAt || now,
            verifyDetail: result.verifyDetail,
          },
        }
      );
    } else {
      stillUnverified += 1;
    }
  }

  return { checked: candidates.length, confirmed, failed, stillUnverified };
}

export interface SamplerConfig {
  intents: string[];
  intervalMs: number;
  dailyCapUsdc: number;
}

export interface SampleDisagreement {
  intent: string;
  miner1Id: string;
  miner2Id: string;
  disagreement: number;
  ts: Date;
}

/**
 * Executes a single sampling round for a given intent:
 * 1. Claims distributed lock in MongoDB to prevent concurrent worker runs.
 * 2. Pre-quotes to learn real price without hardcoded assumptions.
 * 3. Purchases from top 2 named miners concurrently to measure instantaneous disagreement.
 * 4. Records samples with source provenance, verification, and outcomeState.
 * 5. Updates empirical decay estimates in atlas_stats.
 */
export async function sampleIntent(
  db: Db,
  client: TelegraphClient,
  intent: string,
  systemAgentId: string,
  samplerPolicy: AgentPolicy,
  deps: SamplerDependencies = {}
): Promise<{
  samplesCount: number;
  quotedCount: number;
  quoteFailuresByReason: Partial<Record<QuoteFailureClass, number>>;
  noiseMeasurement?: SampleDisagreement;
  unitMismatch?: boolean;
  dailyCapReached?: boolean;
}> {
  // 1. Acquire Distributed Lock with 2-minute TTL
  const lockKey = `sampler_${intent}`;
  const now = deps.now ? deps.now() : new Date();
  const chainId = deps.chainId ?? getConfiguredChainId();
  const verifyTx = deps.verifyTx ?? createDefaultSettlementVerifier(chainId);
  const cooldownMap = deps.cooldownMap ?? defaultMinerCooldowns;
  const lockExpire = new Date(now.getTime() + 2 * 60 * 1000);

  const lockRes = await db.collection("sampler_locks").findOneAndUpdate(
    {
      lockKey,
      $or: [{ lockedUntil: { $lt: now } }, { lockedUntil: { $exists: false } }],
    },
    {
      $set: { lockedUntil: lockExpire, lockedBy: process.pid.toString(), updatedAt: now },
    },
    { upsert: true, returnDocument: "after" }
  );

  if (!lockRes) {
    console.log(`[Sampler] Intent ${intent} is currently locked by another worker.`);
    return { samplesCount: 0, quotedCount: 0, quoteFailuresByReason: {} };
  }

  try {
    const miners = await client.listMiners(intent);
    if (miners.length === 0) {
      await db.collection("atlas_gaps").insertOne({
        intent,
        reason: "NO_MINERS_AVAILABLE",
        ts: now,
      });
      return { samplesCount: 0, quotedCount: 0, quoteFailuresByReason: {} };
    }

    // Determine query params per intent (matching Telegraph node v3 schemas)
    let params: Record<string, unknown> = {};
    if (/^FX_NOW/i.test(intent)) params = { currency: "EUR" };
    else if (intent.startsWith("WEATHER")) params = { location: "London" };
    else if (intent.startsWith("SANCTIONS")) params = { name: "Acme International" };

    // Order miners: prefer overrides -> code-mapped -> rest, dropping incompatible/excluded/cooldown, capped at 8
    const nowMs = now.getTime();
    const minerOverrides =
      deps.minerOverrides ?? parseSamplerMinerOverrides(process.env.SAMPLER_MINER_OVERRIDES);
    const eligibleMiners = orderMinersForSampling(
      miners,
      minerOverrides,
      cooldownMap,
      intent,
      nowMs
    ).slice(0, MAX_MINERS_PER_INTENT_ROUND);

    // 2. Find up to 2 compatible miners that return a valid x402 quote
    const quotedMiners: Array<{
      miner: (typeof miners)[number];
      requestId: string;
      quote: Awaited<ReturnType<TelegraphClient["quote"]>>;
    }> = [];
    const quoteFailuresByReason: Partial<Record<QuoteFailureClass, number>> = {};
    const attemptedMinerIds: string[] = [];

    for (const miner of eligibleMiners) {
      if (quotedMiners.length >= 2) break;
      attemptedMinerIds.push(miner.id);
      const requestId = `sample_${intent}_${miner.id}_${nowMs}`;
      try {
        const quote = await client.quote({
          intent,
          params,
          minerId: miner.id,
          maxPriceUsdc: samplerPolicy.perAskCapUsdc,
          paymentMode: "x402",
          requestId,
        });
        quotedMiners.push({ miner, requestId, quote });
      } catch (quoteErr) {
        const cls = classifyQuoteError(quoteErr);
        quoteFailuresByReason[cls] = (quoteFailuresByReason[cls] || 0) + 1;
        if (cls === "no_compatible_miner") {
          cooldownMap.set(`${intent}:${miner.id}`, nowMs + MINER_COOLDOWN_MS);
        }
      }
    }

    console.log(
      `[Sampler] ${intent} attempted miners (${attemptedMinerIds.length}): [${attemptedMinerIds.join(", ")}]`
    );

    const failureParts = Object.entries(quoteFailuresByReason).map(([k, v]) => `${k}=${v}`);
    if (failureParts.length > 0) {
      console.warn(
        `[Sampler] ${intent} quote summary: quoted=${quotedMiners.length}, failures={${failureParts.join(", ")}}`
      );
    }

    // 3. Purchase from the compatible quoted miners concurrently
    const samplePromises = quotedMiners.map(async ({ miner, requestId, quote }) => {

      let reserved: { period: string; reservedAmount: number };
      try {
        reserved = await reserveBudget(
          db,
          systemAgentId,
          quote.priceUsdc,
          samplerPolicy
        );
      } catch (budgetErr) {
        if (budgetErr instanceof BudgetCapError && budgetErr.code === "DAILY_CAP_EXCEEDED") {
          return { dailyCapReached: true } as any;
        }
        throw budgetErr;
      }
      const { period, reservedAmount } = reserved;

      try {
        const receipt = await client.ask({
          intent,
          params,
          minerId: miner.id,
          maxPriceUsdc: samplerPolicy.perAskCapUsdc,
          paymentMode: "x402",
          requestId,
        });

        const { valueNorm, hash } = normalizeAnswerValue(intent, receipt.answer);
        let outcomeState: string = receipt.outcome || (receipt.txHash ? "paid" : "failed");

        if (valueNorm === null && outcomeState === "paid") {
          outcomeState = "unusable";
        }

        let verification: "confirmed" | "failed" | "unverified" = "failed";
        let verifiedAt: Date | undefined;
        let verifyDetail: string | undefined;
        let sampleDoc: Record<string, any> | undefined;

        const expectedUsdc =
          receipt.asset || quote.asset || process.env.USDC_ADDRESS || DEFAULT_USDC_ADDRESS;
        const expectedPayTo =
          receipt.payTo || quote.payTo || process.env.TELEGRAPH_CONTRACT || DEFAULT_TELEGRAPH_CONTRACT;
        const expectedAmountRaw = receipt.amountRaw ?? quote.amountRaw;

        // Never write unusable/failed/blocked/free rows into atlas_samples,
        // and never write "confirmed" without an on-chain verifier call.
        if (
          outcomeState !== "failed" &&
          outcomeState !== "blocked" &&
          outcomeState !== "unusable" &&
          !receipt.free
        ) {
          if (receipt.txHash && receipt.txHash.startsWith("0x")) {
            const vRes = await verifySampleSettlement(
              receipt.txHash,
              {
                usdc: expectedUsdc,
                payer: receipt.payer,
                payTo: expectedPayTo,
                amountRaw: expectedAmountRaw,
              },
              verifyTx
            );
            verification = vRes.verification;
            verifiedAt = vRes.verifiedAt;
            verifyDetail = vRes.verifyDetail;
          } else {
            verification = "unverified";
          }

          if (outcomeState === "paid") {
            sampleDoc = {
              ts: now,
              chainId,
              intent,
              paramsKey: JSON.stringify(params),
              minerId: miner.id,
              minerMapping: miner.mapping ?? "unknown",
              valueNorm,
              rawAnswerHash: hash,
              txHash: receipt.txHash,
              receiptHash: receipt.receiptHash,
              signalHash: receipt.signalHash,
              priceUsdc: receipt.priceUsdc,
              latencyMs: receipt.latencyMs,
              outcomeState,
              source: client.source,
              verification,
              verifiedAt,
              verifyDetail,
              payTo: expectedPayTo,
              asset: expectedUsdc,
              amountRaw: expectedAmountRaw?.toString(),
              payer: receipt.payer,
            };
          }
        }

        return {
          minerId: miner.id,
          price: receipt.priceUsdc,
          answer: receipt.answer,
          valueNorm,
          txHash: receipt.txHash,
          receiptHash: receipt.receiptHash,
          signalHash: receipt.signalHash,
          outcomeState,
          verification,
          sampleDoc,
        };
      } catch (askErr) {
        await releaseBudget(db, systemAgentId, period, reservedAmount);
        console.error(`[Sampler] Failed to sample miner ${miner.id} for intent ${intent}:`, askErr);
        return null;
      }
    });

    const results = await Promise.all(samplePromises);
    const dailyCapReached = results.some((r: any) => r?.dailyCapReached === true);

    // Reciprocal unit-sanity guard for FX intents
    let unitMismatch = false;
    if (/^FX_NOW/i.test(intent)) {
      const numericPaid = results.filter(
        (r): r is NonNullable<typeof r> & { valueNorm: number; outcomeState: string; sampleDoc?: Record<string, any> } =>
          r !== null &&
          !("dailyCapReached" in r) &&
          r.outcomeState === "paid" &&
          typeof r.valueNorm === "number" &&
          Number.isFinite(r.valueNorm)
      );
      if (numericPaid.length >= 2 && isLikelyReciprocal(numericPaid[0].valueNorm, numericPaid[1].valueNorm)) {
        unitMismatch = true;
        console.warn(
          `[Sampler] ${intent} unit_mismatch detected between ${numericPaid[0].minerId} (${numericPaid[0].valueNorm}) and ${numericPaid[1].minerId} (${numericPaid[1].valueNorm}); excluding both from dataset.`
        );
        for (const r of [numericPaid[0], numericPaid[1]]) {
          r.outcomeState = "unit_mismatch";
          (r as any).valueNorm = null;
          if (r.sampleDoc) {
            r.sampleDoc.outcomeState = "unit_mismatch";
            r.sampleDoc.valueNorm = null;
          }
        }
      }
    }

    for (const r of results) {
      if (r && !("dailyCapReached" in r) && r.sampleDoc) {
        await db.collection("atlas_samples").insertOne(r.sampleDoc);
      }
    }

    // Only compute disagreement on confirmed, valid usable answers
    const collected = results.filter(
      (r): r is NonNullable<typeof r> =>
        r !== null &&
        !("dailyCapReached" in r) &&
        r.outcomeState === "paid" &&
        r.valueNorm !== null &&
        r.verification === "confirmed"
    );

    // 3. Compute instantaneous noise floor if 2 distinct miners succeeded with usable values
    let noiseMeasurement: SampleDisagreement | undefined;
    if (collected.length >= 2) {
      const v1 = collected[0].valueNorm;
      const v2 = collected[1].valueNorm;
      let disagreement = 0;
      if (typeof v1 === "number" && typeof v2 === "number") {
        const avg = (Math.abs(v1) + Math.abs(v2)) / 2 || 1;
        disagreement = Math.abs(v1 - v2) / avg;
      } else {
        disagreement = v1 === v2 ? 0 : 1;
      }

      noiseMeasurement = {
        intent,
        miner1Id: collected[0].minerId,
        miner2Id: collected[1].minerId,
        disagreement,
        ts: now,
      };

      await db.collection("atlas_noise_measurements").insertOne(noiseMeasurement);
    }

    // 4. Update empirical decay estimates in atlas_stats
    await updateDecayEstimates(db, intent).catch((err) => {
      console.warn(`[Sampler] Could not update decay estimates for ${intent}:`, err);
    });

    return {
      samplesCount: collected.length,
      quotedCount: quotedMiners.length,
      quoteFailuresByReason,
      noiseMeasurement,
      unitMismatch,
      dailyCapReached,
    };
  } finally {
    // Release Lock
    await db.collection("sampler_locks").deleteOne({ lockKey });
  }
}
