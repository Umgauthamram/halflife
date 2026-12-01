import fs from "node:fs";
import path from "node:path";
import type { Db } from "mongodb";
import type { Hash } from "viem";
import type { TelegraphClient } from "@half-life/telegraph";
import {
  normalizeAnswerValue,
  getConfiguredChainId,
} from "@half-life/shared";
import {
  verifySettlementTx,
  createChainClient,
  type ExpectedSettlement,
  type VerificationResult,
} from "@half-life/chain";

export const PROBE_PER_MINER_CAP_USDC = 0.02;
export const PROBE_TOTAL_CAP_USDC = 0.10;

export type ProbeSettlementVerifier = (
  txHash: Hash,
  expected: ExpectedSettlement
) => Promise<VerificationResult>;

export interface ProbeArgs {
  intent: string;
  miners: string[];
  buy: boolean;
}

export interface ProbeMinerResult {
  minerId: string;
  priceUsdc: number | null;
  payTo: string | null;
  network: string | null;
  status: string;
  errorClass?: string;
  errorMessage?: string;
  latencyMs?: number;
  rawAnswer?: unknown;
  valueNorm?: number | string | null;
  txHash?: string | null;
  verification?: "confirmed" | "failed" | "unverified" | "skipped";
  verifyDetail?: string;
}

export function classifyProbeError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  if (/not in allowlist|allowlist/i.test(msg)) return "allowlist";
  if (/not configured USDC|payment token/i.test(msg)) return "asset";
  if (/No compatible exact payment option/i.test(msg)) return "network_option_missing";
  if (/exceeds per-ask cap/i.test(msg)) return "cap";
  if (/no_compatible_miner/i.test(msg)) return "no_compatible_miner";
  if (/status 5\d\d|HTTP 5\d\d|\b50[0-9]\b/i.test(msg)) return "http_5xx";
  if (
    /timeout|timed out|AbortError|ETIMEDOUT/i.test(msg) ||
    name === "TimeoutError" ||
    name === "AbortError"
  ) {
    return "timeout";
  }
  return "other";
}

export function parseProbeArgs(argv: string[]): ProbeArgs {
  let intent = "";
  let minersRaw = "";
  let buy = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--buy") {
      buy = true;
    } else if (arg === "--intent") {
      intent = (argv[++i] || "").trim();
    } else if (arg.startsWith("--intent=")) {
      intent = arg.slice("--intent=".length).trim();
    } else if (arg === "--miners") {
      minersRaw = (argv[++i] || "").trim();
    } else if (arg.startsWith("--miners=")) {
      minersRaw = arg.slice("--miners=".length).trim();
    } else {
      throw new Error(
        `Unknown argument '${arg}'. Usage: pnpm tsx scripts/probe-miners.ts --intent FX_NOW_EUR --miners 31009,774921,31001 [--buy]`
      );
    }
  }

  if (!intent) {
    throw new Error(
      "Missing --intent. Usage: pnpm tsx scripts/probe-miners.ts --intent FX_NOW_EUR --miners 31009,774921,31001 [--buy]"
    );
  }

  const miners = minersRaw
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);

  if (miners.length === 0) {
    throw new Error(
      "Missing or empty --miners. Usage: pnpm tsx scripts/probe-miners.ts --intent FX_NOW_EUR --miners 31009,774921,31001 [--buy]"
    );
  }

  return { intent, miners, buy };
}

export function defaultParamsForIntent(intent: string): Record<string, unknown> {
  if (/^FX_NOW/i.test(intent)) return { currency: "EUR" };
  if (intent.startsWith("WEATHER")) return { location: "London" };
  if (intent.startsWith("SANCTIONS")) return { name: "Acme International" };
  return {};
}

export function checkProbeTotalCostCap(
  quotes: Array<{ minerId: string; priceUsdc: number }>,
  maxTotalUsdc: number = PROBE_TOTAL_CAP_USDC
): { allowed: boolean; totalUsdc: number; reason?: string } {
  const totalUsdc = quotes.reduce(
    (sum, q) => sum + (Number.isFinite(q.priceUsdc) ? q.priceUsdc : 0),
    0
  );
  if (totalUsdc > maxTotalUsdc + 1e-9) {
    return {
      allowed: false,
      totalUsdc,
      reason: `Total quoted probe cost $${totalUsdc.toFixed(4)} USDC exceeds $${maxTotalUsdc.toFixed(2)} USDC safety cap; refusing to buy.`,
    };
  }
  return { allowed: true, totalUsdc };
}

export function formatProbeResults(results: ProbeMinerResult[], buy: boolean): string {
  const lines: string[] = [];
  if (!buy) {
    lines.push("miner | priceUsdc | payTo | network | status");
    for (const r of results) {
      const priceStr = r.priceUsdc !== null ? `$${r.priceUsdc.toFixed(4)}` : "-";
      const statusStr = r.errorClass ? `${r.status} (${r.errorClass})` : r.status;
      lines.push(
        `${r.minerId} | ${priceStr} | ${r.payTo || "-"} | ${r.network || "-"} | ${statusStr}`
      );
    }
    return lines.join("\n");
  }

  lines.push("miner | priceUsdc | latencyMs | rawAnswer | valueNorm | txHash | verification");
  for (const r of results) {
    const priceStr = r.priceUsdc !== null ? `$${r.priceUsdc.toFixed(4)}` : "-";
    const latencyStr = typeof r.latencyMs === "number" ? `${r.latencyMs}ms` : "-";
    const rawStr = r.rawAnswer !== undefined ? JSON.stringify(r.rawAnswer) : "-";
    const normStr = r.valueNorm !== undefined && r.valueNorm !== null ? String(r.valueNorm) : "null";
    const txStr = r.txHash || "-";
    const verStr = r.verification || r.status;
    lines.push(
      `${r.minerId} | ${priceStr} | ${latencyStr} | ${rawStr} | ${normStr} | ${txStr} | ${verStr}`
    );
  }
  return lines.join("\n");
}

export async function runProbe(opts: {
  intent: string;
  miners: string[];
  buy: boolean;
  client: TelegraphClient;
  verifyTx?: ProbeSettlementVerifier;
  db?: Db;
  evidenceDir?: string;
  writeEvidenceFile?: (filePath: string, data: string) => void;
  now?: () => Date;
  chainId?: number;
}): Promise<{
  results: ProbeMinerResult[];
  totalQuotedUsdc: number;
  abortedByCostCap: boolean;
  evidencePath?: string;
}> {
  const now = opts.now ? opts.now() : new Date();
  const nowMs = now.getTime();
  const params = defaultParamsForIntent(opts.intent);
  const chainId = opts.chainId ?? getConfiguredChainId();

  const quoted: Array<{
    minerId: string;
    priceUsdc: number;
    payTo: string;
    network: string;
    asset: string;
    amountRaw: bigint;
    requestId: string;
  }> = [];
  const results: ProbeMinerResult[] = [];

  for (const minerId of opts.miners) {
    const requestId = `probe_${opts.intent}_${minerId}_${nowMs}`;
    try {
      const q = await opts.client.quote({
        intent: opts.intent,
        params,
        minerId,
        maxPriceUsdc: PROBE_PER_MINER_CAP_USDC,
        paymentMode: "x402",
        requestId,
      });
      quoted.push({
        minerId,
        priceUsdc: q.priceUsdc,
        payTo: q.payTo,
        network: q.network,
        asset: q.asset,
        amountRaw: q.amountRaw,
        requestId,
      });
      if (!opts.buy) {
        results.push({
          minerId,
          priceUsdc: q.priceUsdc,
          payTo: q.payTo,
          network: q.network,
          status: "quoted",
        });
      }
    } catch (err) {
      const errorClass = classifyProbeError(err);
      results.push({
        minerId,
        priceUsdc: null,
        payTo: null,
        network: null,
        status: "quote_failed",
        errorClass,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const costCheck = checkProbeTotalCostCap(quoted);
  if (!opts.buy) {
    return {
      results,
      totalQuotedUsdc: costCheck.totalUsdc,
      abortedByCostCap: false,
    };
  }

  if (!costCheck.allowed) {
    throw new Error(costCheck.reason);
  }

  const verifyTx =
    opts.verifyTx ??
    ((txHash: Hash, expected: ExpectedSettlement) =>
      verifySettlementTx(createChainClient(chainId), txHash, expected));

  for (const q of quoted) {
    try {
      const receipt = await opts.client.ask({
        intent: opts.intent,
        params,
        minerId: q.minerId,
        maxPriceUsdc: PROBE_PER_MINER_CAP_USDC,
        paymentMode: "x402",
        requestId: q.requestId,
      });

      const { valueNorm } = normalizeAnswerValue(opts.intent, receipt.answer);
      let verification: ProbeMinerResult["verification"] = "unverified";
      let verifyDetail: string | undefined;

      if (receipt.txHash && receipt.txHash.startsWith("0x")) {
        const expectedUsdc =
          receipt.asset || q.asset || process.env.USDC_ADDRESS || "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
        const expectedPayTo = receipt.payTo || q.payTo;
        const expectedAmountRaw = receipt.amountRaw ?? q.amountRaw;

        try {
          const v = await verifyTx(receipt.txHash as Hash, {
            usdc: expectedUsdc,
            payer: receipt.payer,
            payTo: expectedPayTo,
            amountRaw: expectedAmountRaw,
          });
          verification = v.status === "confirmed" ? "confirmed" : "failed";
          verifyDetail = v.detail;
        } catch (vErr) {
          verification = "unverified";
          verifyDetail = vErr instanceof Error ? vErr.message : String(vErr);
        }
      }

      results.push({
        minerId: q.minerId,
        priceUsdc: receipt.priceUsdc,
        payTo: receipt.payTo || q.payTo,
        network: q.network,
        status: receipt.outcome,
        latencyMs: receipt.latencyMs,
        rawAnswer: receipt.answer,
        valueNorm,
        txHash: receipt.txHash || null,
        verification,
        verifyDetail,
      });
    } catch (askErr) {
      results.push({
        minerId: q.minerId,
        priceUsdc: q.priceUsdc,
        payTo: q.payTo,
        network: q.network,
        status: "ask_failed",
        errorClass: classifyProbeError(askErr),
        errorMessage: askErr instanceof Error ? askErr.message : String(askErr),
        verification: "skipped",
      });
    }
  }

  const payload = {
    source: "probe" as const,
    intent: opts.intent,
    chainId,
    ts: now.toISOString(),
    totalQuotedUsdc: costCheck.totalUsdc,
    results,
  };

  if (opts.db) {
    await opts.db.collection("probe_runs").insertOne({
      ...payload,
      ts: now,
    });
  }

  const dateTag = now.toISOString().replace(/[:.]/g, "-");
  const evidenceDir = opts.evidenceDir || path.resolve(process.cwd(), "docs", "evidence");
  const evidencePath = path.join(evidenceDir, `probe-${dateTag}.json`);
  const serialized = JSON.stringify(payload, null, 2);

  if (opts.writeEvidenceFile) {
    opts.writeEvidenceFile(evidencePath, serialized);
  } else {
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(evidencePath, serialized, "utf8");
  }

  return {
    results,
    totalQuotedUsdc: costCheck.totalUsdc,
    abortedByCostCap: false,
    evidencePath,
  };
}
