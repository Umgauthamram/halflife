import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { LiveTelegraphClient } from "./live.js";

const TEST_PRIVATE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as const;
const TELEGRAPH_CONTRACT = "0x3624eb012b5e998bb57b6be6c9cfc9c4bc5eb99b";
const USDC_CONTRACT = "0xcc194e1a843b658526d0d5c431f670028582ae17";

describe("LiveTelegraphClient x402 Security & Robustness", () => {
  let client: LiveTelegraphClient;

  beforeEach(() => {
    client = new LiveTelegraphClient({
      nodeUrl: "http://mock-node:7148",
      privateKey: TEST_PRIVATE_KEY,
      chainId: 11155111,
      telegraphContract: TELEGRAPH_CONTRACT,
      usdcContract: USDC_CONTRACT,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("1. valid 402 flow -> success receipt", async () => {
    const fetchMock = vi.fn();
    // 1st call: quote (402)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          x402Version: 2,
          resource: "http://mock-node:7148/engine/v1/ask",
          accepts: [
            {
              network: "eip155:11155111",
              scheme: "exact",
              payTo: TELEGRAPH_CONTRACT,
              asset: USDC_CONTRACT,
              amount: "10000",
            },
          ],
        }),
        { status: 402, headers: { "Content-Type": "application/json" } }
      )
    );
    // 2nd call: paid retry (200)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: { pair: "EUR/USD", rate: 1.0854, timestamp: Date.now() },
          signal_hash: "0xabc123",
          miner_id: "miner_alpha",
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "payment-response": Buffer.from(JSON.stringify({ transaction: "0xsettlement123" })).toString("base64"),
          },
        }
      )
    );
    // 3rd call: signal verification lookup (200)
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "confirmed" }), { status: 200 })
    );

    global.fetch = fetchMock;

    const receipt = await client.ask({
      intent: "FX_NOW",
      params: { pair: "EUR/USD" },
      maxPriceUsdc: 0.05,
      paymentMode: "x402",
      requestId: "req_valid_1",
    });

    expect(receipt.outcome).toBe("paid");
    expect(receipt.priceUsdc).toBe(0.01);
    expect(receipt.txHash).toBe("0xsettlement123");
    expect(receipt.source).toBe("live");
    expect(receipt.signalVerification).toBe("confirmed");
    expect(typeof receipt.latencyMs).toBe("number");
    expect(receipt.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("2. 402 with wrong network -> rejects before signing", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          accepts: [
            {
              network: "eip155:1", // Mainnet instead of Sepolia
              scheme: "exact",
              payTo: TELEGRAPH_CONTRACT,
              asset: USDC_CONTRACT,
              amount: "10000",
            },
          ],
        }),
        { status: 402 }
      )
    );

    await expect(
      client.ask({
        intent: "FX_NOW",
        params: {},
        maxPriceUsdc: 0.05,
        paymentMode: "x402",
        requestId: "req_wrong_network",
      })
    ).rejects.toThrow(/No compatible exact payment option/);
  });

  it("3. 402 with wrong asset -> rejects before signing", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          accepts: [
            {
              network: "eip155:11155111",
              scheme: "exact",
              payTo: TELEGRAPH_CONTRACT,
              asset: "0x000000000000000000000000000000000000dead",
              amount: "10000",
            },
          ],
        }),
        { status: 402 }
      )
    );

    await expect(
      client.ask({
        intent: "FX_NOW",
        params: {},
        maxPriceUsdc: 0.05,
        paymentMode: "x402",
        requestId: "req_wrong_asset",
      })
    ).rejects.toThrow(/not configured USDC/);
  });

  it("4. 402 with payTo not in allowlist -> rejects before signing", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          accepts: [
            {
              network: "eip155:11155111",
              scheme: "exact",
              payTo: "0xdeadbeef00000000000000000000000000000001",
              asset: USDC_CONTRACT,
              amount: "10000",
            },
          ],
        }),
        { status: 402 }
      )
    );

    await expect(
      client.ask({
        intent: "FX_NOW",
        params: {},
        maxPriceUsdc: 0.05,
        paymentMode: "x402",
        requestId: "req_bad_dest",
      })
    ).rejects.toThrow(/not in allowlist/);
  });

  it("5. 402 with amount > per-ask cap -> rejects before signing", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          accepts: [
            {
              network: "eip155:11155111",
              scheme: "exact",
              payTo: TELEGRAPH_CONTRACT,
              asset: USDC_CONTRACT,
              amount: "100000", // 0.10 USDC
            },
          ],
        }),
        { status: 402 }
      )
    );

    await expect(
      client.ask({
        intent: "FX_NOW",
        params: {},
        maxPriceUsdc: 0.05, // Cap is 0.05 USDC = 50,000 micro-USDC
        paymentMode: "x402",
        requestId: "req_exceeds_cap",
      })
    ).rejects.toThrow(/exceeds per-ask cap/);
  });

  it("6. 402 missing amount -> rejects before signing", async () => {
    global.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          accepts: [
            {
              network: "eip155:11155111",
              scheme: "exact",
              payTo: TELEGRAPH_CONTRACT,
              asset: USDC_CONTRACT,
            },
          ],
        }),
        { status: 402 }
      )
    );

    await expect(
      client.ask({
        intent: "FX_NOW",
        params: {},
        maxPriceUsdc: 0.05,
        paymentMode: "x402",
        requestId: "req_missing_amount",
      })
    ).rejects.toThrow(/amount is missing/);
  });

  it("7. second 402 differs from quote -> aborts before re-signing", async () => {
    const fetchMock = vi.fn();
    // 1st call (quote)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          accepts: [
            {
              network: "eip155:11155111",
              scheme: "exact",
              payTo: TELEGRAPH_CONTRACT,
              asset: USDC_CONTRACT,
              amount: "10000",
            },
          ],
        }),
        { status: 402 }
      )
    );
    // 2nd call (paid retry) returns different 402 challenge
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          accepts: [
            {
              network: "eip155:11155111",
              scheme: "exact",
              payTo: TELEGRAPH_CONTRACT,
              asset: USDC_CONTRACT,
              amount: "50000", // Price jumped!
            },
          ],
        }),
        { status: 402 }
      )
    );

    global.fetch = fetchMock;

    await expect(
      client.ask({
        intent: "FX_NOW",
        params: {},
        maxPriceUsdc: 0.1,
        paymentMode: "x402",
        requestId: "req_quote_mismatch",
      })
    ).rejects.toThrow(/Second 402 challenge differs from quoted terms/);
  });

  it("8. paid retry returns 500 -> returns failed_paid with signed amount", async () => {
    const fetchMock = vi.fn();
    // 1st call (quote)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          accepts: [
            {
              network: "eip155:11155111",
              scheme: "exact",
              payTo: TELEGRAPH_CONTRACT,
              asset: USDC_CONTRACT,
              amount: "10000",
            },
          ],
        }),
        { status: 402 }
      )
    );
    // 2nd call returns 500
    fetchMock.mockResolvedValueOnce(
      new Response("Internal Server Error", { status: 500 })
    );

    global.fetch = fetchMock;

    const receipt = await client.ask({
      intent: "FX_NOW",
      params: {},
      maxPriceUsdc: 0.05,
      paymentMode: "x402",
      requestId: "req_500",
    });

    expect(receipt.outcome).toBe("failed_paid");
    expect(receipt.priceUsdc).toBe(0.01);
    expect(receipt.error).toMatch(/Payment submitted but ask failed \(500\)/);
  });

  it("9. node returns null answer -> failed_paid (paid but unusable)", async () => {
    const fetchMock = vi.fn();
    // 1st call (quote)
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          accepts: [
            {
              network: "eip155:11155111",
              scheme: "exact",
              payTo: TELEGRAPH_CONTRACT,
              asset: USDC_CONTRACT,
              amount: "10000",
            },
          ],
        }),
        { status: 402 }
      )
    );
    // 2nd call returns null answer
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ result: null, signal_hash: "0x123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    // 3rd call for signal
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }));

    global.fetch = fetchMock;

    const receipt = await client.ask({
      intent: "FX_NOW",
      params: {},
      maxPriceUsdc: 0.05,
      paymentMode: "x402",
      requestId: "req_null_answer",
    });

    expect(receipt.outcome).toBe("failed_paid");
    expect(receipt.priceUsdc).toBe(0.01);
  });

  it("10. timeout triggers abort", async () => {
    global.fetch = vi.fn().mockImplementation(() => {
      const err = new Error("The operation was aborted");
      err.name = "TimeoutError";
      return Promise.reject(err);
    });

    await expect(
      client.quote({
        intent: "FX_NOW",
        params: {},
        maxPriceUsdc: 0.05,
        paymentMode: "x402",
        requestId: "req_timeout",
      })
    ).rejects.toThrow(/aborted/);
  });

  it("11. unpaid 200 with null schema -> returns failed", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ request_schema: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ request_schema: null, result: { rate: 1.08 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    global.fetch = fetchMock;

    const receipt = await client.ask({
      intent: "UNKNOWN_INTENT",
      params: {},
      maxPriceUsdc: 0.05,
      paymentMode: "x402",
      requestId: "req_free_null_schema",
    });

    expect(receipt.outcome).toBe("failed");
    expect(receipt.error).toMatch(/without a usable schema or answer/);
  });

  it("12. unpaid 200 with valid FX answer -> returns paid with free: true and unverified", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ result: { rate: 1.085, pair: "EUR/USD" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          miner_id: "miner_free",
          result: { rate: 1.085, pair: "EUR/USD" },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }
      )
    );
    global.fetch = fetchMock;

    const receipt = await client.ask({
      intent: "FX_NOW_EUR",
      params: { currency: "EUR" },
      maxPriceUsdc: 0.05,
      paymentMode: "x402",
      requestId: "req_free_valid",
    });

    expect(receipt.outcome).toBe("paid");
    expect(receipt.free).toBe(true);
    expect(receipt.priceUsdc).toBe(0);
    expect(receipt.verification).toBe("unverified");
  });

  it("13. unpaid 200 with null answer -> returns failed", async () => {
    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ result: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ result: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    global.fetch = fetchMock;

    const receipt = await client.ask({
      intent: "FX_NOW_EUR",
      params: { currency: "EUR" },
      maxPriceUsdc: 0.05,
      paymentMode: "x402",
      requestId: "req_free_null_answer",
    });

    expect(receipt.outcome).toBe("failed");
    expect(receipt.error).toMatch(/without a usable schema or answer/);
  });

  it("14. defaults to Base Sepolia exact@eip155:84532 with extra.name USDC", async () => {
    const baseClient = new LiveTelegraphClient({
      nodeUrl: "http://mock-node:7148",
      privateKey: TEST_PRIVATE_KEY,
      telegraphContract: TELEGRAPH_CONTRACT,
    });
    const baseUsdc = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";

    const fetchMock = vi.fn();
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          x402Version: 2,
          resource: "http://mock-node:7148/engine/v1/ask",
          accepts: [
            {
              network: "eip155:84532",
              scheme: "exact",
              payTo: TELEGRAPH_CONTRACT,
              asset: baseUsdc,
              amount: "10000",
              extra: { name: "USDC", version: "2" },
            },
          ],
        }),
        { status: 402, headers: { "Content-Type": "application/json" } }
      )
    );
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          result: { pair: "EUR/USD", rate: 1.0854, timestamp: Date.now() },
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "payment-response": Buffer.from(JSON.stringify({ transaction: "0x" + "a".repeat(64) })).toString("base64"),
          },
        }
      )
    );
    global.fetch = fetchMock;

    const receipt = await baseClient.ask({
      intent: "FX_NOW_EUR",
      params: { currency: "EUR" },
      maxPriceUsdc: 0.05,
      paymentMode: "x402",
      requestId: "req_base_sepolia",
    });

    expect(receipt.outcome).toBe("paid");
    expect(receipt.asset).toBe(baseUsdc);
    expect(receipt.txHash).toBe("0x" + "a".repeat(64));
  });

  it("15. listMiners parses rich fields from /intents/{intent} and ignores cost_per_call", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          miners: [
            {
              id: 31009,
              name: "Code Miner",
              mapping: "code",
              compatible: true,
              compatibilityReason: "schema matched",
              compatibleEndpoints: ["ask"],
              cost_per_call: 0.01,
            },
            {
              miner_id: "31005",
              mapping: "llm",
              compatible: false,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    global.fetch = fetchMock;

    const miners = await client.listMiners("FX_NOW_EUR");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe("http://mock-node:7148/engine/v1/intents/FX_NOW_EUR");
    expect(miners).toEqual([
      {
        id: "31009",
        name: "Code Miner",
        address: undefined,
        rank: undefined,
        score: undefined,
        priceUsdc: undefined,
        mapping: "code",
        compatible: true,
        compatibilityReason: "schema matched",
        compatibleEndpoints: ["ask"],
      },
      {
        id: "31005",
        name: undefined,
        address: undefined,
        rank: undefined,
        score: undefined,
        priceUsdc: undefined,
        mapping: "llm",
        compatible: false,
        compatibilityReason: undefined,
        compatibleEndpoints: undefined,
      },
    ]);
  });

  it("16. listMiners falls back to /intents/{intent}/miners when detail endpoint fails or is empty", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            miners: [{ id: "774921", name: "Fallback Miner" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    global.fetch = fetchMock;

    const miners = await client.listMiners("FX_NOW_EUR");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe("http://mock-node:7148/engine/v1/intents/FX_NOW_EUR/miners");
    expect(miners).toHaveLength(1);
    expect(miners[0].id).toBe("774921");
    expect(miners[0].mapping).toBeUndefined();
    expect(miners[0].compatible).toBeUndefined();
  });
});
