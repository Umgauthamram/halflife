import { NextRequest, NextResponse } from "next/server";
import crypto from "node:crypto";
import { ObjectId } from "mongodb";
import { getDb } from "../../../../lib/mongodb";
import { authenticateApiKey } from "../../../../lib/api-key";
import { decide, type CachedAnswer } from "@half-life/governor";
import { createTelegraphClient, type TelegraphReceipt } from "@half-life/telegraph";
import { verifySettlementTx, createChainClient } from "@half-life/chain";
import { normalizeAnswerValue, getConfiguredChainId, type AtlasStats } from "@half-life/shared";

async function verifyReceiptOnChain(
  receipt: TelegraphReceipt,
  quote: { asset: string; payTo: string; amountRaw: bigint },
  payer?: string,
  chainId: number = getConfiguredChainId()
): Promise<{ verificationStatus: "confirmed" | "failed" | "unverified"; verifiedAt?: Date; verifyDetail?: string }> {
  if (!receipt.txHash || !receipt.txHash.startsWith("0x")) {
    return { verificationStatus: "unverified" };
  }
  try {
    const rpcUrl =
      chainId === 84532
        ? process.env.BASE_SEPOLIA_RPC_URL?.trim() || "https://sepolia.base.org"
        : process.env.SEPOLIA_RPC_URL?.trim() || "https://rpc.sepolia.org";
    const chainClient = createChainClient(chainId, rpcUrl);
    const defaultUsdc =
      chainId === 84532
        ? "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
        : "0xcc194e1a843B658526D0D5C431f670028582Ae17";
    const vResult = await verifySettlementTx(chainClient, receipt.txHash as `0x${string}`, {
      usdc: quote.asset || process.env.USDC_ADDRESS || defaultUsdc,
      payer,
      payTo: quote.payTo || process.env.TELEGRAPH_CONTRACT || "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b",
      amountRaw: quote.amountRaw,
    });
    return {
      verificationStatus: vResult.status,
      verifiedAt: new Date(),
      verifyDetail: vResult.detail,
    };
  } catch {
    return { verificationStatus: "unverified" };
  }
}

export async function POST(req: NextRequest) {
  const routeStartMs = performance.now();
  let db;
  let inFlightClaimed = false;
  let agentId = "";
  let ownerId = "";
  let requestId = "";

  try {
    // 1. Authenticate API Key
    const authHeader = req.headers.get("Authorization");
    const authResult = await authenticateApiKey(authHeader, "ask");
    agentId = authResult.agentId;
    ownerId = authResult.ownerId;

    // 2. Validate JSON Request Body
    const body = await req.json().catch(() => ({}));
    const { intent, params, stake: requestedStake } = body;
    requestId = body.requestId;

    if (!intent || typeof intent !== "string") {
      return NextResponse.json({ error: "Missing or invalid 'intent'" }, { status: 400 });
    }
    if (!params || typeof params !== "object") {
      return NextResponse.json({ error: "Missing or invalid 'params'" }, { status: 400 });
    }
    if (!requestId || typeof requestId !== "string") {
      return NextResponse.json({ error: "Missing or invalid 'requestId' for idempotency" }, { status: 400 });
    }

    db = await getDb();

    // 3. Idempotency Check & Atomic In-Flight Reservation
    const existingDecision = await db.collection("decisions").findOne({ agentId, requestId });
    if (existingDecision) {
      if (existingDecision.status === "in_flight") {
        return NextResponse.json(
          { error: "Request currently being processed", requestId },
          { status: 409 }
        );
      }
      return NextResponse.json({
        idempotent: true,
        action: existingDecision.action,
        reason: existingDecision.reason,
        inputs: existingDecision.inputs,
        purchaseId: existingDecision.purchaseId,
        cachedAnswer: existingDecision.cachedAnswer,
      });
    }

    try {
      await db.collection("decisions").insertOne({
        agentId,
        ownerId,
        requestId,
        intent,
        status: "in_flight",
        createdAt: new Date(),
      });
      inFlightClaimed = true;
    } catch (insertErr: any) {
      if (insertErr.code === 11000) {
        const racedDecision = await db.collection("decisions").findOne({ agentId, requestId });
        return NextResponse.json({
          idempotent: true,
          action: racedDecision?.action || "in_flight",
          reason: racedDecision?.reason,
          purchaseId: racedDecision?.purchaseId,
        });
      }
      throw insertErr;
    }

    // 4. Fetch Agent & Check Status & Policy
    let agentQueryId: string | ObjectId = agentId;
    try {
      agentQueryId = new ObjectId(agentId);
    } catch {}

    const agent = await db.collection("agents").findOne({
      $or: [{ _id: agentQueryId as unknown as ObjectId }, { id: agentId }],
      ownerId,
    });

    if (!agent) {
      await db.collection("decisions").deleteOne({ agentId, requestId });
      return NextResponse.json({ error: "Agent not found" }, { status: 404 });
    }

    if (agent.status !== "active") {
      await db.collection("decisions").deleteOne({ agentId, requestId });
      return NextResponse.json(
        { action: "refuse", reason: "Agent is currently paused by kill switch" },
        { status: 403 }
      );
    }

    if (agent.allowedIntents && !agent.allowedIntents.includes(intent)) {
      await db.collection("decisions").deleteOne({ agentId, requestId });
      return NextResponse.json(
        { action: "refuse", reason: `Intent '${intent}' is not permitted by agent policy` },
        { status: 403 }
      );
    }

    const stake = typeof requestedStake === "number" ? requestedStake : (agent.policy?.stakeDefault ?? 100);
    const paramsHash = crypto.createHash("sha256").update(JSON.stringify(params)).digest("hex");
    const now = Date.now();

    // 5. Check Cache
    const cachedEntry = await db.collection("cache_entries").findOne({
      agentId,
      intent,
      paramsHash,
    });

    let cached: CachedAnswer | null = null;
    if (cachedEntry) {
      cached = {
        id: cachedEntry._id.toString(),
        purchaseId: cachedEntry.purchaseId,
        answeredAt: new Date(cachedEntry.answeredAt).getTime(),
        confidence: cachedEntry.confidence,
      };
    }

    // 6. Fetch Atlas Stats
    const statsDoc = await db.collection("atlas_stats").findOne({ intent });
    let stats: AtlasStats | null = null;
    if (statsDoc) {
      stats = {
        intent: statsDoc.intent,
        window: statsDoc.window,
        driftCurve: statsDoc.driftCurve,
        noiseFloor: statsDoc.noiseFloor,
        sampleCount: statsDoc.sampleCount,
        computedAt: statsDoc.computedAt,
        calibrated: statsDoc.calibrated,
      };
    }

    // 7. Obtain Real Pre-Quote from Telegraph Client
    const telegraphClient = createTelegraphClient();
    const dailyCap = agent.policy?.dailyCapUsdc ?? 1.0;
    const perAskCap = agent.policy?.perAskCapUsdc ?? 0.05;

    let quote;
    try {
      quote = await telegraphClient.quote({
        intent,
        params,
        maxPriceUsdc: perAskCap,
        paymentMode: "x402",
        requestId,
      });
    } catch (quoteErr: any) {
      await db.collection("decisions").deleteOne({ agentId, requestId });
      return NextResponse.json(
        { action: "failed", error: `Telegraph quote pre-check failed: ${quoteErr.message || String(quoteErr)}` },
        { status: 502 }
      );
    }

    const priceUsdc = quote.priceUsdc;

    // 8. Governor Decide Action
    let decisionResult;
    if (agent.mode === "naive") {
      decisionResult = {
        action: "buy" as const,
        reason: "Naive agent mode configured to buy on every request",
        inputs: {
          ageSeconds: cached ? (now - cached.answeredAt) / 1000 : 0,
          drift: 0,
          noiseFloor: stats?.noiseFloor ?? 0,
          price: priceUsdc,
          calibrated: stats?.calibrated ?? false,
        },
      };
    } else {
      decisionResult = decide({ intent, now, stake }, cached, stats, priceUsdc);
    }

    // 9. Process Reuse Decision
    if (decisionResult.action === "reuse" && cachedEntry) {
      const reuseLatencyMs = Math.max(0, Math.round(performance.now() - routeStartMs));
      // Update Decision record to completed
      await db.collection("decisions").updateOne(
        { agentId, requestId },
        {
          $set: {
            status: "completed",
            stake,
            action: "reuse",
            reason: decisionResult.reason,
            inputs: decisionResult.inputs,
            purchaseId: cachedEntry.purchaseId,
            cacheEntryId: cachedEntry._id.toString(),
            cachedAnswer: cachedEntry.answer,
            shadowCostUsdc: priceUsdc,
            savedUsdc: priceUsdc,
            latencyMs: reuseLatencyMs,
            updatedAt: new Date(),
          },
        }
      );

      // Record in Shadow Ledger (Live Savings)
      await db.collection("shadow_ledger").insertOne({
        agentId,
        ownerId,
        intent,
        requestId,
        action: "reuse",
        naiveCostUsdc: priceUsdc,
        actualCostUsdc: 0.0,
        capitalSavedUsdc: priceUsdc,
        createdAt: new Date(),
      });

      // Update Agent aggregates
      await db.collection("agents").updateOne(
        { $or: [{ _id: agentQueryId as unknown as ObjectId }, { id: agentId }] },
        {
          $inc: {
            "stats.totalReuses": 1,
            "stats.capitalSavedUsdc": priceUsdc,
          },
        }
      );

      return NextResponse.json({
        action: "reuse",
        reason: decisionResult.reason,
        answer: cachedEntry.answer,
        ageSeconds: decisionResult.inputs.ageSeconds,
        purchaseId: cachedEntry.purchaseId,
        inputs: decisionResult.inputs,
        capitalSavedUsdc: priceUsdc,
        latencyMs: reuseLatencyMs,
      });
    }

    // 10. Execute Fresh Buy
    if (priceUsdc > perAskCap) {
      await db.collection("decisions").deleteOne({ agentId, requestId });
      return NextResponse.json(
        { action: "refuse", reason: `Price ($${priceUsdc}) exceeds per-ask cap ($${perAskCap})` },
        { status: 400 }
      );
    }

    // Atomic budget reservation
    const todayPeriod = new Date().toISOString().slice(0, 10).replace(/-/g, "");
    let budgetRes = { modifiedCount: 0, upsertedCount: 0 };
    try {
      budgetRes = await db.collection("budget_counters").updateOne(
        {
          agentId,
          period: todayPeriod,
          spentUsdc: { $lte: dailyCap - priceUsdc },
        },
        {
          $inc: { spentUsdc: priceUsdc },
          $setOnInsert: { createdAt: new Date() },
        },
        { upsert: true }
      );
    } catch (budgetErr: any) {
      if (budgetErr?.code !== 11000) throw budgetErr;
    }

    if (budgetRes.modifiedCount === 0 && budgetRes.upsertedCount === 0) {
      await db.collection("decisions").deleteOne({ agentId, requestId });
      return NextResponse.json(
        { action: "refuse", reason: `Daily spending cap of $${dailyCap.toFixed(2)} exceeded` },
        { status: 400 }
      );
    }

    // Call Telegraph to execute buy
    let receipt: TelegraphReceipt;
    try {
      receipt = await telegraphClient.ask({
        intent,
        params,
        maxPriceUsdc: perAskCap,
        paymentMode: "x402",
        requestId,
      });
    } catch (askErr: any) {
      // Release budget reservation on unhandled exception
      await db.collection("budget_counters").updateOne(
        { agentId, period: todayPeriod },
        { $inc: { spentUsdc: -priceUsdc } }
      );
      await db.collection("decisions").deleteOne({ agentId, requestId });
      return NextResponse.json(
        { action: "failed", error: `Telegraph execution failed: ${askErr.message || String(askErr)}` },
        { status: 502 }
      );
    }

    const buyLatencyMs = receipt.latencyMs ?? Math.max(0, Math.round(performance.now() - routeStartMs));

    // Budget release rule:
    // If outcome is "failed" or "blocked" (payment was NOT signed), release budget and never write to purchases.
    // If outcome is "failed_paid", do NOT release budget: funds were signed/spent.
    if (receipt.outcome === "failed" || receipt.outcome === "blocked") {
      await db.collection("budget_counters").updateOne(
        { agentId, period: todayPeriod },
        { $inc: { spentUsdc: -priceUsdc } }
      );
      await db.collection("decisions").updateOne(
        { agentId, requestId },
        {
          $set: {
            status: "completed",
            stake,
            action: receipt.outcome,
            reason: receipt.error || decisionResult.reason,
            inputs: decisionResult.inputs,
            latencyMs: buyLatencyMs,
            updatedAt: new Date(),
          },
        }
      );
      return NextResponse.json({
        action: receipt.outcome,
        outcome: receipt.outcome,
        reason: receipt.error || decisionResult.reason,
        error: receipt.error,
        ageSeconds: 0,
        latencyMs: buyLatencyMs,
        verification: "failed",
        inputs: decisionResult.inputs,
      });
    }

    const chainId = getConfiguredChainId(process.env.CHAIN_ID);
    const { verificationStatus, verifiedAt, verifyDetail } = await verifyReceiptOnChain(
      receipt,
      quote,
      agent.walletAddress,
      chainId
    );

    // Store in purchases ledger
    const purchaseDoc = {
      agentId,
      ownerId,
      chainId,
      intent,
      params,
      minerId: receipt.minerId,
      minerName: receipt.minerName,
      minerRank: receipt.minerRank,
      priceUsdc: receipt.priceUsdc,
      paymentMode: "x402",
      txHash: receipt.txHash,
      receiptHash: receipt.receiptHash,
      signalHash: receipt.signalHash,
      answer: receipt.answer,
      confidence: receipt.confidence,
      outcome: receipt.outcome || "paid",
      askedAt: receipt.askedAt,
      answeredAt: receipt.answeredAt,
      latencyMs: buyLatencyMs,
      source: telegraphClient.source,
      verification: verificationStatus,
      verifiedAt,
      verifyDetail,
      createdAt: new Date(),
    };

    const purchaseInsert = await db.collection("purchases").insertOne(purchaseDoc);
    const purchaseId = purchaseInsert.insertedId.toString();

    // Optional Cross-Check for conflicting answers when crossCheck policy is enabled
    let crossCheckMeta: {
      agreement?: "agree" | "conflict" | "unchecked";
      uncertainty?: string;
      disagreementRatio?: number;
      tolerance?: number;
      minerIds?: string[];
      answers?: Array<{ minerId: string; answer: unknown }>;
    } = {};

    if (agent.policy?.crossCheck && receipt.outcome === "paid") {
      const tolerance = agent.policy?.crossCheckTolerance ?? stats?.noiseFloor ?? 0.005;
      try {
        const miners = await telegraphClient.listMiners(intent);
        const secondMiner = miners.find((m) => m.id && m.id !== receipt.minerId);

        if (!secondMiner) {
          crossCheckMeta = { agreement: "unchecked", uncertainty: "single_source" };
        } else {
          const secondReqId = `${requestId}_crosscheck`;
          let secondQuote: Awaited<ReturnType<typeof telegraphClient.quote>> | null = null;
          try {
            secondQuote = await telegraphClient.quote({
              intent,
              params,
              minerId: secondMiner.id,
              maxPriceUsdc: perAskCap,
              paymentMode: "x402",
              requestId: secondReqId,
            });
          } catch {
            secondQuote = null;
          }

          if (!secondQuote || secondQuote.priceUsdc > perAskCap) {
            crossCheckMeta = { agreement: "unchecked", uncertainty: "single_source" };
          } else {
            let secondBudgetRes = { modifiedCount: 0, upsertedCount: 0 };
            try {
              secondBudgetRes = await db.collection("budget_counters").updateOne(
                {
                  agentId,
                  period: todayPeriod,
                  spentUsdc: { $lte: dailyCap - secondQuote.priceUsdc },
                },
                {
                  $inc: { spentUsdc: secondQuote.priceUsdc },
                  $setOnInsert: { createdAt: new Date() },
                },
                { upsert: true }
              );
            } catch (budgetErr: any) {
              if (budgetErr?.code !== 11000) throw budgetErr;
            }

            if (secondBudgetRes.modifiedCount === 0 && secondBudgetRes.upsertedCount === 0) {
              crossCheckMeta = { agreement: "unchecked", uncertainty: "single_source" };
            } else {
              let secondReceipt: TelegraphReceipt | null = null;
              try {
                secondReceipt = await telegraphClient.ask({
                  intent,
                  params,
                  minerId: secondMiner.id,
                  maxPriceUsdc: perAskCap,
                  paymentMode: "x402",
                  requestId: secondReqId,
                });
              } catch {
                await db.collection("budget_counters").updateOne(
                  { agentId, period: todayPeriod },
                  { $inc: { spentUsdc: -secondQuote.priceUsdc } }
                );
                crossCheckMeta = { agreement: "unchecked", uncertainty: "single_source" };
              }

              if (secondReceipt) {
                if (secondReceipt.outcome === "failed" || secondReceipt.outcome === "blocked") {
                  await db.collection("budget_counters").updateOne(
                    { agentId, period: todayPeriod },
                    { $inc: { spentUsdc: -secondQuote.priceUsdc } }
                  );
                  crossCheckMeta = { agreement: "unchecked", uncertainty: "single_source" };
                } else {
                  const secondVerif = await verifyReceiptOnChain(
                    secondReceipt,
                    secondQuote,
                    agent.walletAddress,
                    chainId
                  );
                  await db.collection("purchases").insertOne({
                    agentId,
                    ownerId,
                    chainId,
                    intent,
                    params,
                    minerId: secondReceipt.minerId,
                    minerName: secondReceipt.minerName,
                    minerRank: secondReceipt.minerRank,
                    priceUsdc: secondReceipt.priceUsdc,
                    paymentMode: "x402",
                    txHash: secondReceipt.txHash,
                    receiptHash: secondReceipt.receiptHash,
                    signalHash: secondReceipt.signalHash,
                    answer: secondReceipt.answer,
                    confidence: secondReceipt.confidence,
                    outcome: secondReceipt.outcome || "paid",
                    askedAt: secondReceipt.askedAt,
                    answeredAt: secondReceipt.answeredAt,
                    latencyMs: secondReceipt.latencyMs,
                    source: telegraphClient.source,
                    verification: secondVerif.verificationStatus,
                    verifiedAt: secondVerif.verifiedAt,
                    verifyDetail: secondVerif.verifyDetail,
                    createdAt: new Date(),
                  });

                  if (secondReceipt.outcome === "paid") {
                    const v1 = normalizeAnswerValue(intent, receipt.answer).valueNorm;
                    const v2 = normalizeAnswerValue(intent, secondReceipt.answer).valueNorm;
                    let disagreementRatio = 1;
                    if (typeof v1 === "number" && typeof v2 === "number") {
                      const avg = (Math.abs(v1) + Math.abs(v2)) / 2 || 1;
                      disagreementRatio = Math.abs(v1 - v2) / avg;
                    } else if (v1 !== null && v2 !== null) {
                      disagreementRatio = v1 === v2 ? 0 : 1;
                    }

                    if (disagreementRatio <= tolerance) {
                      crossCheckMeta = {
                        agreement: "agree",
                        disagreementRatio,
                        tolerance,
                        minerIds: [receipt.minerId, secondReceipt.minerId],
                      };
                    } else {
                      crossCheckMeta = {
                        agreement: "conflict",
                        disagreementRatio,
                        tolerance,
                        minerIds: [receipt.minerId, secondReceipt.minerId],
                        answers: [
                          { minerId: receipt.minerId, answer: receipt.answer },
                          { minerId: secondReceipt.minerId, answer: secondReceipt.answer },
                        ],
                      };
                    }
                  } else {
                    crossCheckMeta = { agreement: "unchecked", uncertainty: "single_source" };
                  }
                }
              }
            }
          }
        }
      } catch {
        crossCheckMeta = { agreement: "unchecked", uncertainty: "single_source" };
      }
    }

    // Only update cache if the answer is valid and NOT in conflict (never cache failed_paid or conflict)
    if (receipt.outcome === "paid" && crossCheckMeta.agreement !== "conflict") {
      if (cachedEntry?.answer) {
        try {
          const oldVal = typeof cachedEntry.answer === "number" ? cachedEntry.answer : parseFloat(cachedEntry.answer?.rate || cachedEntry.answer?.rates?.USD || cachedEntry.answer?.value);
          const newVal = typeof receipt.answer === "number" ? receipt.answer : parseFloat((receipt.answer as any)?.rate || (receipt.answer as any)?.rates?.USD || (receipt.answer as any)?.value);
          if (!isNaN(oldVal) && !isNaN(newVal) && oldVal !== 0) {
            const actualDrift = Math.abs(newVal - oldVal) / Math.abs(oldVal);
            const tolerance = stats?.noiseFloor ?? 0.002;
            const wasStale = actualDrift > tolerance;
            await db.collection("stale_decision_events").insertOne({
              agentId,
              ownerId,
              intent,
              cachedVal: oldVal,
              freshVal: newVal,
              actualDrift,
              tolerance,
              wasStale,
              ts: new Date(),
            });
            if (wasStale) {
              await db.collection("agents").updateOne(
                { $or: [{ _id: agentQueryId as unknown as ObjectId }, { id: agentId }] },
                { $inc: { "stats.staleErrorsCount": 1 } }
              );
            }
          }
        } catch {}
      }

      await db.collection("cache_entries").updateOne(
        { agentId, intent, paramsHash },
        {
          $set: {
            ownerId,
            purchaseId,
            answer: receipt.answer,
            confidence: receipt.confidence,
            answeredAt: receipt.answeredAt,
          },
        },
        { upsert: true }
      );
    }

    // Finalize decision record
    await db.collection("decisions").updateOne(
      { agentId, requestId },
      {
        $set: {
          status: "completed",
          stake,
          action: receipt.outcome === "paid" ? "buy" : "failed_paid",
          reason: decisionResult.reason,
          inputs: decisionResult.inputs,
          purchaseId,
          latencyMs: buyLatencyMs,
          updatedAt: new Date(),
        },
      }
    );

    return NextResponse.json({
      action: receipt.outcome === "paid" ? "buy" : "failed_paid",
      reason: decisionResult.reason,
      answer: crossCheckMeta.agreement === "conflict" ? null : receipt.answer,
      ageSeconds: 0,
      purchaseId,
      txHash: receipt.txHash,
      receiptHash: receipt.receiptHash,
      signalHash: receipt.signalHash,
      outcome: receipt.outcome,
      verification: verificationStatus,
      priceUsdc: receipt.priceUsdc,
      latencyMs: buyLatencyMs,
      inputs: decisionResult.inputs,
      ...crossCheckMeta,
    });
  } catch (err: unknown) {
    if (db && inFlightClaimed && agentId && requestId) {
      await db.collection("decisions").deleteOne({ agentId, requestId }).catch(() => {});
    }
    console.error("[API v1 ask error]:", err);
    const message = err instanceof Error ? err.message : "Internal server error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
