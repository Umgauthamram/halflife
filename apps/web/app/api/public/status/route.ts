import { NextResponse } from "next/server";
import { getDb } from "../../../../lib/mongodb";
import {
  computeSamplerState,
  selectMerkleAndLastVerifiedTx,
  formatPublicStatusNetwork,
  extractHeartbeatDiagnostics,
} from "../../../../lib/sampler-status";
import { getPublicDatasetFilter } from "../../../../lib/dataset-filter";
import { estimateDailySpendUsdc, parseSamplerIntents, getConfiguredChainId } from "@half-life/shared";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const db = await getDb();
    const nowMs = Date.now();
    const chainId = getConfiguredChainId(process.env.CHAIN_ID);

    // 1. Fetch Sampler Heartbeat & Status
    const heartbeatDoc = await db.collection("sampler_heartbeat").findOne({ id: "worker_heartbeat" });
    const lastLoopAt = heartbeatDoc?.lastLoopAt ? new Date(heartbeatDoc.lastLoopAt) : null;
    const lastSuccessAt = heartbeatDoc?.lastSuccessAt ? new Date(heartbeatDoc.lastSuccessAt) : null;

    const envIntervalMs = parseInt(process.env.SAMPLER_INTERVAL_MS || "600000", 10);
    const samplerIntervalMs =
      typeof heartbeatDoc?.samplerIntervalMs === "number"
        ? heartbeatDoc.samplerIntervalMs
        : !isNaN(envIntervalMs) && envIntervalMs >= 30000
        ? envIntervalMs
        : 600000;
    const samplerIntervalSeconds = Math.round(samplerIntervalMs / 1000);

    const { running: isRunning, status: overallStatus } = computeSamplerState({
      now: nowMs,
      heartbeat: heartbeatDoc
        ? {
            lastLoopAt: heartbeatDoc.lastLoopAt,
            consecutiveFailures: heartbeatDoc.consecutiveFailures,
            paused: heartbeatDoc.paused,
          }
        : null,
      intervalMs: samplerIntervalMs,
      paused: Boolean(heartbeatDoc?.paused),
    });

    // 2. Sample Counts (Live vs Verification Breakdown vs Quarantine, scoped to configured chainId)
    const [
      liveSamplesCount,
      confirmedSamplesCount,
      unverifiedSamplesCount,
      failedSamplesCount,
      quarantinedSamplesCount,
    ] = await Promise.all([
      db.collection("atlas_samples").countDocuments({ source: "live", chainId }),
      db.collection("atlas_samples").countDocuments({ source: "live", chainId, verification: "confirmed" }),
      db.collection("atlas_samples").countDocuments({ source: "live", chainId, verification: "unverified" }),
      db.collection("atlas_samples").countDocuments({ source: "live", chainId, verification: "failed" }),
      db.collection("atlas_samples_quarantine").countDocuments({}).catch(() => 0),
    ]);

    const latestLiveSample = await db
      .collection("atlas_samples")
      .findOne({ source: "live", chainId }, { sort: { ts: -1 } });

    const lastSampleAt = latestLiveSample?.ts ? new Date(latestLiveSample.ts).toISOString() : null;
    const secondsSinceLastSample = latestLiveSample?.ts
      ? Math.floor((nowMs - new Date(latestLiveSample.ts).getTime()) / 1000)
      : null;

    // 3. Last Verified Settlement Transaction (newest confirmed live sample or purchase on configured chainId)
    const latestConfirmedPurchase = await db.collection("purchases").findOne(
      { verification: "confirmed", source: "live", chainId },
      { sort: { verifiedAt: -1, createdAt: -1 } }
    );

    // 4. Calibrated Intents
    const calibratedDocs = await db
      .collection("atlas_stats")
      .find({ calibrated: true })
      .toArray();
    const calibratedIntents = calibratedDocs.map((d) => d.intent);

    // 5. Compute Daily Spend (today UTC)
    const todayStart = new Date();
    todayStart.setUTCHours(0, 0, 0, 0);

    const todaySamples = await db
      .collection("atlas_samples")
      .find({ ts: { $gte: todayStart }, source: "live", chainId })
      .toArray();

    const dailySpendUsdc = todaySamples.reduce(
      (sum, s) => sum + (typeof s.priceUsdc === "number" ? s.priceUsdc : 0),
      0
    );

    // 6. Compute Merkle Root & lastVerifiedTx over Confirmed Dataset Rows only (configured chainId)
    const confirmedDatasetSamples = await db
      .collection("atlas_samples")
      .find(getPublicDatasetFilter(chainId))
      .sort({ ts: -1 })
      .limit(50)
      .toArray();

    const { merkleRoot, lastVerifiedTx } = selectMerkleAndLastVerifiedTx(
      confirmedDatasetSamples as any,
      latestConfirmedPurchase as any
    );

    const dailyCapUsdc = parseFloat(process.env.SAMPLER_DAILY_CAP_USDC || "10.0");
    const configuredIntentsCount = Array.isArray(heartbeatDoc?.runningIntents) && heartbeatDoc.runningIntents.length > 0
      ? heartbeatDoc.runningIntents.length
      : parseSamplerIntents(process.env.SAMPLER_INTENTS).length;
    const lastKnownPrice = typeof latestLiveSample?.priceUsdc === "number" ? latestLiveSample.priceUsdc : null;
    const estimatedDailySpendUsdc = estimateDailySpendUsdc({
      intents: configuredIntentsCount,
      minersPerIntent: 2,
      intervalMs: samplerIntervalMs,
      priceUsdc: lastKnownPrice,
    });

    const { quoteFailuresByReason, unitMismatches, lastError } = extractHeartbeatDiagnostics(heartbeatDoc as any);

    return NextResponse.json(
      {
        service: "half-life-atlas",
        status: overallStatus,
        chainId,
        network: formatPublicStatusNetwork(chainId),
        contract: process.env.TELEGRAPH_CONTRACT || "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
        sampler: {
          running: isRunning,
          paused: Boolean(heartbeatDoc?.paused),
          pauseReason: heartbeatDoc?.pauseReason || null,
          samplerIntervalSeconds,
          lastLoopAt: lastLoopAt?.toISOString() || null,
          lastSuccessAt: lastSuccessAt?.toISOString() || null,
          lastSampleAt,
          secondsSinceLastSample,
          consecutiveFailures: heartbeatDoc?.consecutiveFailures ?? 0,
          lastError,
          quoteFailuresByReason,
          unitMismatches,
          liveSamples: liveSamplesCount,
          confirmedSamples: confirmedSamplesCount,
          unverifiedSamples: unverifiedSamplesCount,
          failedSamples: failedSamplesCount,
          quarantinedSamples: quarantinedSamplesCount,
          spentTodayUsdc: Number(dailySpendUsdc.toFixed(4)),
          dailySpendUsdc: Number(dailySpendUsdc.toFixed(4)),
          estimatedDailySpendUsdc,
          dailyCapUsdc,
        },
        calibratedIntents,
        lastVerifiedTx,
        merkleRoot,
        timestamp: new Date().toISOString(),
      },
      {
        headers: {
          "Cache-Control": "public, s-maxage=10, stale-while-revalidate=30",
        },
      }
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Internal error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
