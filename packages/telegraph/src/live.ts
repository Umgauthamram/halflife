import {
  createWalletClient,
  http,
  type PrivateKeyAccount,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia, sepolia } from "viem/chains";
import crypto from "node:crypto";
import type { Miner } from "@half-life/shared";
import { guardTransaction, type ChainGuardConfig } from "@half-life/chain";
import type { AskRequest, TelegraphClient, TelegraphQuote, TelegraphReceipt, PurchaseOutcome } from "./client.js";
import { validateAnswerForIntent } from "./schemas.js";

export interface LiveTelegraphConfig {
  nodeUrl: string;
  privateKey: `0x${string}`;
  chainId?: number;
  rpcUrl?: string;
  telegraphContract?: string;
  usdcContract?: string;
  payToAllowlist?: string[];
}

export class LiveTelegraphClient implements TelegraphClient {
  readonly source = "live" as const;
  private nodeUrl: string;
  private account: PrivateKeyAccount;
  private walletClient: ReturnType<typeof createWalletClient>;
  private chainId: number;
  private network: string;
  private telegraphContract: string;
  private usdcContract: string;
  private payToAllowlist: string[];

  constructor(config: LiveTelegraphConfig) {
    this.nodeUrl = config.nodeUrl.replace(/\/+$/, "");
    this.account = privateKeyToAccount(config.privateKey);
    this.chainId = config.chainId ?? 84532;
    this.network = `eip155:${this.chainId}`;
    const chain = this.chainId === 84532 ? baseSepolia : sepolia;
    const defaultRpcUrl =
      this.chainId === 84532 ? "https://sepolia.base.org" : "https://rpc.sepolia.org";

    this.walletClient = createWalletClient({
      account: this.account,
      chain,
      transport: http(config.rpcUrl || defaultRpcUrl),
    });

    const defaultUsdc =
      this.chainId === 84532
        ? "0x036CbD53842c5426634e7929541eC2318f3dCF7e"
        : "0xcc194e1a843B658526D0D5C431f670028582Ae17";

    this.telegraphContract = (config.telegraphContract || "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b").toLowerCase();
    this.usdcContract = (config.usdcContract || process.env.USDC_ADDRESS || defaultUsdc).toLowerCase();

    const envAllowlist = (process.env.TELEGRAPH_PAYTO_ALLOWLIST || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const configuredAllowlist = (config.payToAllowlist || []).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const combinedAllowlist = Array.from(new Set([this.telegraphContract, ...envAllowlist, ...configuredAllowlist]));
    this.payToAllowlist = combinedAllowlist;
  }

  async listIntents(): Promise<string[]> {
    const res = await fetch(`${this.nodeUrl}/engine/v1/intents`, {
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      throw new Error(`Failed to list intents from Telegraph node: ${res.statusText}`);
    }
    const data: any = await res.json();
    if (!data.intents || !Array.isArray(data.intents)) {
      return [];
    }
    return data.intents.map((i: any) => i.intent_id || i.intent_name);
  }

  private mapMiners(miners: any[]): Miner[] {
    return miners.map((m: any) => ({
      id: String(m.id ?? m.miner_id ?? ""),
      name: m.name ?? m.slug,
      address: m.address ?? m.base_url,
      rank: m.rank,
      score: m.score,
      priceUsdc: typeof m.priceUsdc === "number" ? m.priceUsdc : (typeof m.price === "number" ? m.price : undefined),
      mapping: m.mapping === "code" || m.mapping === "llm" ? m.mapping : undefined,
      compatible: typeof m.compatible === "boolean" ? m.compatible : undefined,
      compatibilityReason:
        typeof m.compatibilityReason === "string"
          ? m.compatibilityReason
          : typeof m.compatibility_reason === "string"
          ? m.compatibility_reason
          : undefined,
      compatibleEndpoints: Array.isArray(m.compatibleEndpoints)
        ? m.compatibleEndpoints.map(String)
        : Array.isArray(m.compatible_endpoints)
        ? m.compatible_endpoints.map(String)
        : undefined,
    }));
  }

  async listMiners(intent: string): Promise<Miner[]> {
    const encodedIntent = encodeURIComponent(intent);
    try {
      const detailRes = await fetch(`${this.nodeUrl}/engine/v1/intents/${encodedIntent}`, {
        signal: AbortSignal.timeout(15000),
      });
      if (detailRes.ok) {
        const detailData: any = await detailRes.json();
        if (Array.isArray(detailData?.miners) && detailData.miners.length > 0) {
          return this.mapMiners(detailData.miners);
        }
      }
    } catch {
      // Fall back to /miners endpoint
    }

    const res = await fetch(`${this.nodeUrl}/engine/v1/intents/${encodedIntent}/miners`, {
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      return [];
    }
    const data: any = await res.json();
    const miners = Array.isArray(data?.miners) ? data.miners : [];
    return this.mapMiners(miners);
  }

  async quote(request: AskRequest): Promise<TelegraphQuote> {
    const askEndpoint = request.minerId
      ? `${this.nodeUrl}/engine/v1/ask/${encodeURIComponent(request.minerId)}`
      : `${this.nodeUrl}/engine/v1/ask`;

    const res = await fetch(askEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        intent: request.intent,
        params: request.params,
      }),
      signal: AbortSignal.timeout(15000),
    });

    if (res.status === 200) {
      return {
        priceUsdc: 0.0,
        payTo: this.telegraphContract,
        asset: this.usdcContract,
        network: this.network,
        amountRaw: 0n,
        resource: askEndpoint,
      };
    }

    if (res.status !== 402) {
      const errText = await res.text();
      throw new Error(`Telegraph quote failed with status ${res.status}: ${errText}`);
    }

    const paymentRequiredHeader = res.headers.get("payment-required");
    let challengeData: any;
    if (paymentRequiredHeader) {
      challengeData = JSON.parse(Buffer.from(paymentRequiredHeader, "base64").toString("utf-8"));
    } else {
      challengeData = await res.json();
    }

    const accepts = challengeData.accepts || [];
    const exactOption = accepts.find(
      (a: any) => a.network === this.network && a.scheme === "exact"
    );

    if (!exactOption) {
      const available = Array.isArray(accepts)
        ? accepts.map((a: any) => `${a.scheme || "?"}@${a.network || "?"}`).join(", ")
        : "none";
      throw new Error(
        `No compatible exact payment option found for ${this.network} (available: [${available}]; keys: [${Object.keys(challengeData || {}).join(", ")}])`
      );
    }

    // Require exactOption.amount; reject missing, zero, or non-numeric amounts
    if (exactOption.amount === undefined || exactOption.amount === null || exactOption.amount === "") {
      throw new Error("Challenge exactOption.amount is missing");
    }
    const amountStr = String(exactOption.amount);
    if (!/^\d+$/.test(amountStr) || BigInt(amountStr) === 0n) {
      throw new Error(`Challenge exactOption.amount is invalid or zero: ${amountStr}`);
    }
    const amountRaw = BigInt(amountStr);

    // Compare against per-ask cap using exact bigint math
    const maxAllowedBigInt = BigInt(Math.floor(request.maxPriceUsdc * 1_000_000));
    if (amountRaw > maxAllowedBigInt) {
      throw new Error(
        `Required payment ${amountRaw} micro-USDC exceeds per-ask cap ${maxAllowedBigInt} micro-USDC`
      );
    }

    // Validate payTo against allowlist
    const payTo = (exactOption.payTo || "").toLowerCase();
    if (!payTo || !this.payToAllowlist.includes(payTo)) {
      throw new Error(`Payment destination '${exactOption.payTo}' is not in allowlist`);
    }

    // Validate asset against configured USDC
    const asset = (exactOption.asset || "").toLowerCase();
    if (asset !== this.usdcContract) {
      throw new Error(`Payment token '${exactOption.asset}' is not configured USDC (${this.usdcContract})`);
    }

    // Build guard allowlists from CONFIG ONLY, never from challenge
    const guardConfig: ChainGuardConfig = {
      allowedChainId: this.chainId,
      allowedDestinations: this.payToAllowlist,
      allowedTokens: [this.usdcContract],
    };

    guardTransaction(
      {
        chainId: this.chainId,
        to: payTo,
        token: asset,
        tokenAmount: amountRaw,
        requiredTokenAmount: maxAllowedBigInt,
      },
      guardConfig
    );

    const priceUsdc = Number(amountRaw) / 1_000_000;
    return {
      priceUsdc,
      payTo,
      asset,
      network: exactOption.network,
      amountRaw,
      resource: challengeData.resource || askEndpoint,
      eip712Name: exactOption.extra?.name,
      eip712Version: exactOption.extra?.version,
      maxTimeoutSeconds:
        typeof exactOption.maxTimeoutSeconds === "number" ? exactOption.maxTimeoutSeconds : undefined,
      acceptedExtra:
        exactOption.extra && typeof exactOption.extra === "object" ? exactOption.extra : undefined,
    };
  }

  async ask(request: AskRequest): Promise<TelegraphReceipt> {
    const startMs = performance.now();
    const getLatencyMs = () => Math.max(0, Math.round(performance.now() - startMs));
    const askedAt = new Date();
    const askEndpoint = request.minerId
      ? `${this.nodeUrl}/engine/v1/ask/${encodeURIComponent(request.minerId)}`
      : `${this.nodeUrl}/engine/v1/ask`;

    // 1. Send unpaid request, parse & validate quote
    const quote = await this.quote(request);

    if (quote.priceUsdc === 0) {
      const freeRes = await fetch(askEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ intent: request.intent, params: request.params }),
        signal: AbortSignal.timeout(15000),
      });

      if (!freeRes.ok) {
        return {
          minerId: request.minerId || "unknown",
          minerAddress: this.telegraphContract,
          minerRank: 1,
          priceUsdc: 0.0,
          txHash: "",
          signalHash: "",
          answer: null,
          askedAt,
          answeredAt: new Date(), latencyMs: getLatencyMs(),
          outcome: "failed",
          source: "live",
          verification: "failed",
          error: `Intent returned ${freeRes.status} without a usable schema or answer`,
        };
      }

      let body: any;
      try {
        body = await freeRes.json();
      } catch {
        return {
          minerId: request.minerId || "unknown",
          minerAddress: this.telegraphContract,
          minerRank: 1,
          priceUsdc: 0.0,
          txHash: "",
          signalHash: "",
          answer: null,
          askedAt,
          answeredAt: new Date(), latencyMs: getLatencyMs(),
          outcome: "failed",
          source: "live",
          verification: "failed",
          error: "Intent returned 200 without a usable schema or answer (invalid JSON)",
        };
      }

      const hasNullSchema =
        body === null ||
        typeof body !== "object" ||
        ("request_schema" in body && body.request_schema === null) ||
        ("schema" in body && body.schema === null);

      const rawAnswer = body?.result !== undefined ? body.result : body;
      const isEmptyObject =
        typeof rawAnswer === "object" &&
        rawAnswer !== null &&
        !Array.isArray(rawAnswer) &&
        Object.keys(rawAnswer).length === 0;

      if (hasNullSchema || rawAnswer === null || rawAnswer === undefined || isEmptyObject) {
        return {
          minerId: String(body?.miner_id || request.minerId || "unknown"),
          minerName: body?.miner_name,
          minerAddress: this.telegraphContract,
          minerRank: body?.rank || 1,
          priceUsdc: 0.0,
          txHash: "",
          signalHash: body?.signal_hash || "",
          answer: null,
          askedAt,
          answeredAt: new Date(), latencyMs: getLatencyMs(),
          outcome: "failed",
          source: "live",
          verification: "failed",
          error: "Intent returned 200 without a usable schema or answer",
        };
      }

      let validatedAnswer: unknown;
      try {
        validatedAnswer = validateAnswerForIntent(request.intent, rawAnswer);
      } catch (err: any) {
        return {
          minerId: String(body?.miner_id || request.minerId || "unknown"),
          minerName: body?.miner_name,
          minerAddress: this.telegraphContract,
          minerRank: body?.rank || 1,
          priceUsdc: 0.0,
          txHash: "",
          signalHash: body?.signal_hash || "",
          answer: null,
          askedAt,
          answeredAt: new Date(), latencyMs: getLatencyMs(),
          outcome: "failed",
          source: "live",
          verification: "failed",
          error: `Intent returned 200 without a usable schema or answer: ${err.message || String(err)}`,
        };
      }

      return {
        minerId: String(body.miner_id || request.minerId || "default"),
        minerName: body.miner_name,
        minerAddress: this.telegraphContract,
        minerRank: body.rank || 1,
        priceUsdc: 0.0,
        txHash: "",
        signalHash: body.signal_hash || "",
        answer: validatedAnswer,
        confidence: 1.0,
        askedAt,
        answeredAt: new Date(), latencyMs: getLatencyMs(),
        outcome: "paid",
        free: true,
        source: "live",
        verification: "unverified",
      };
    }

    // 2. Sign EIP-712 TransferWithAuthorization
    const domain = {
      name: quote.eip712Name || (this.chainId === 84532 ? "USDC" : "USD Coin"),
      version: quote.eip712Version || "2",
      chainId: this.chainId,
      verifyingContract: quote.asset as `0x${string}`,
    };

    const types = {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    };

    const nonce = `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")}` as `0x${string}`;

    const now = Math.floor(Date.now() / 1000);
    const validAfter = BigInt(now - 60);
    // Respect server maxTimeoutSeconds (capped at 120s)
    const timeoutWindow = Math.min(quote.maxTimeoutSeconds ?? 60, 120);
    const validBefore = BigInt(now + timeoutWindow);

    const authMessage = {
      from: this.account.address,
      to: quote.payTo as `0x${string}`,
      value: quote.amountRaw,
      validAfter,
      validBefore,
      nonce,
    };

    const signature = await this.walletClient.signTypedData({
      account: this.account,
      domain,
      types,
      primaryType: "TransferWithAuthorization",
      message: authMessage,
    });

    // 3. Construct x402 v2 PaymentSignature Payload
    const paymentPayload = {
      x402Version: 2,
      resource: quote.resource,
      accepted: {
        network: quote.network,
        scheme: "exact",
        payTo: quote.payTo,
        asset: quote.asset,
        amount: quote.amountRaw.toString(),
        ...(quote.maxTimeoutSeconds !== undefined ? { maxTimeoutSeconds: quote.maxTimeoutSeconds } : {}),
        ...(quote.acceptedExtra ? { extra: quote.acceptedExtra } : {}),
      },
      payload: {
        signature,
        authorization: {
          from: this.account.address,
          to: quote.payTo,
          value: quote.amountRaw.toString(),
          validAfter: validAfter.toString(),
          validBefore: validBefore.toString(),
          nonce,
        },
      },
    };

    const paymentSignatureHeader = Buffer.from(JSON.stringify(paymentPayload)).toString("base64");

    // 4. Retry Ask with Payment Proof
    let paidRes: Response;
    try {
      paidRes = await fetch(askEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "payment-signature": paymentSignatureHeader,
        },
        body: JSON.stringify({
          intent: request.intent,
          params: request.params,
        }),
        signal: AbortSignal.timeout(15000),
      });
    } catch (netErr: any) {
      return {
        minerId: request.minerId || "unknown",
        minerAddress: quote.payTo,
        minerRank: 1,
        priceUsdc: quote.priceUsdc,
        txHash: "",
        signalHash: "",
        answer: null,
        askedAt,
        answeredAt: new Date(), latencyMs: getLatencyMs(),
        outcome: "failed_paid",
        source: "live",
        verification: "unverified",
        payTo: quote.payTo,
        amountRaw: quote.amountRaw,
        asset: quote.asset,
        payer: this.account.address,
        error: `Network failure after signing payment: ${netErr.message || String(netErr)}`,
      };
    }

    // Abort if the second response is a 402 challenge differing from quoted terms
    if (paidRes.status === 402) {
      let secondChallenge: any;
      const header402 = paidRes.headers.get("payment-required");
      try {
        secondChallenge = header402
          ? JSON.parse(Buffer.from(header402, "base64").toString("utf-8"))
          : await paidRes.json();
      } catch {}

      const secondExact = secondChallenge?.accepts?.find(
        (a: any) => a.network === this.network && a.scheme === "exact"
      );

      if (
        secondExact &&
        (secondExact.payTo?.toLowerCase() !== quote.payTo.toLowerCase() ||
          secondExact.asset?.toLowerCase() !== quote.asset.toLowerCase() ||
          BigInt(secondExact.amount || "0") !== quote.amountRaw)
      ) {
        throw new Error("Second 402 challenge differs from quoted terms (payTo, asset, or price changed)");
      }

      const serverErr =
        typeof secondChallenge?.error === "string" && secondChallenge.error
          ? `: ${secondChallenge.error}`
          : "";

      return {
        minerId: request.minerId || "unknown",
        minerAddress: quote.payTo,
        minerRank: 1,
        priceUsdc: quote.priceUsdc,
        txHash: "",
        signalHash: "",
        answer: null,
        askedAt,
        answeredAt: new Date(), latencyMs: getLatencyMs(),
        outcome: "failed_paid",
        source: "live",
        verification: "unverified",
        payTo: quote.payTo,
        amountRaw: quote.amountRaw,
        asset: quote.asset,
        payer: this.account.address,
        error: `Server returned second 402 challenge after payment submission${serverErr}`,
      };
    }

    // Extract headers (txHash, receiptHash)
    let txHash = "";
    const paymentResponseHeader = paidRes.headers.get("payment-response");
    if (paymentResponseHeader) {
      try {
        const parsed = JSON.parse(Buffer.from(paymentResponseHeader, "base64").toString("utf-8"));
        txHash = parsed.transaction || parsed.tx_hash || "";
      } catch {}
    }

    const telegraphReceiptHeader = paidRes.headers.get("x-telegraph-receipt");
    let receiptHash = "";
    if (telegraphReceiptHeader) {
      try {
        const parsed = JSON.parse(Buffer.from(telegraphReceiptHeader, "base64").toString("utf-8"));
        receiptHash = parsed.receipt_hash || "";
        if (!txHash) txHash = parsed.tx_hash || "";
      } catch {}
    }

    // If paid retry fails (non-2xx), do NOT throw. Return TelegraphReceipt with outcome: "failed_paid"
    if (!paidRes.ok) {
      let errText = "";
      try {
        errText = await paidRes.text();
      } catch {}
      return {
        minerId: request.minerId || "unknown",
        minerAddress: quote.payTo,
        minerRank: 1,
        priceUsdc: quote.priceUsdc,
        txHash,
        receiptHash,
        signalHash: "",
        answer: null,
        askedAt,
        answeredAt: new Date(), latencyMs: getLatencyMs(),
        outcome: "failed_paid",
        source: "live",
        verification: "unverified",
        payTo: quote.payTo,
        amountRaw: quote.amountRaw,
        asset: quote.asset,
        payer: this.account.address,
        error: `Payment submitted but ask failed (${paidRes.status}): ${errText}`,
      };
    }

    // Unparseable body -> outcome: "failed_paid"
    let body: any;
    try {
      body = await paidRes.json();
    } catch (parseErr: any) {
      return {
        minerId: request.minerId || "unknown",
        minerAddress: quote.payTo,
        minerRank: 1,
        priceUsdc: quote.priceUsdc,
        txHash,
        receiptHash,
        signalHash: "",
        answer: null,
        askedAt,
        answeredAt: new Date(), latencyMs: getLatencyMs(),
        outcome: "failed_paid",
        source: "live",
        verification: "unverified",
        payTo: quote.payTo,
        amountRaw: quote.amountRaw,
        asset: quote.asset,
        payer: this.account.address,
        error: "Unparseable response body from Telegraph node",
      };
    }

    const signalHash = body?.signal_hash || "";
    const rawAnswer = body?.result ?? body;

    let outcome: PurchaseOutcome = "paid";
    let validatedAnswer: unknown = rawAnswer;

    if (rawAnswer === null || rawAnswer === undefined) {
      outcome = "failed_paid";
    } else {
      try {
        validatedAnswer = validateAnswerForIntent(request.intent, rawAnswer);
      } catch {
        outcome = "failed_paid";
      }
    }

    // Signal verification lookup
    let signalVerification = "unavailable";
    if (signalHash) {
      try {
        const sigRes = await fetch(`${this.nodeUrl}/engine/v1/signal/${encodeURIComponent(signalHash)}`, {
          signal: AbortSignal.timeout(5000),
        });
        if (sigRes.ok) {
          const sigData: any = await sigRes.json();
          signalVerification = sigData?.status || (sigData?.verified ? "verified" : "confirmed");
        } else {
          signalVerification = "unavailable";
        }
      } catch {
        signalVerification = "unavailable";
      }
    }

    return {
      minerId: String(body?.miner_id || request.minerId || "unknown"),
      minerName: body?.miner_name,
      minerAddress: quote.payTo,
      minerRank: body?.rank || 1,
      priceUsdc: quote.priceUsdc,
      txHash,
      receiptHash,
      signalHash,
      answer: validatedAnswer,
      confidence: body?.confidence ?? 1.0,
      askedAt,
      answeredAt: new Date(), latencyMs: getLatencyMs(),
      outcome,
      source: "live",
      verification: "unverified",
      signalVerification,
      payTo: quote.payTo,
      amountRaw: quote.amountRaw,
      asset: quote.asset,
      payer: this.account.address,
    };
  }
}
