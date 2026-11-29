import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { createTelegraphClient } from "./factory.js";
import { MockTelegraphClient } from "./mock.js";

describe("createTelegraphClient factory", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("returns MockTelegraphClient when TELEGRAPH_MODE=mock and NODE_ENV!=production", () => {
    process.env.TELEGRAPH_MODE = "mock";
    process.env.NODE_ENV = "development";
    const client = createTelegraphClient();
    expect(client).toBeInstanceOf(MockTelegraphClient);
  });

  it("strictly throws when TELEGRAPH_MODE=mock and NODE_ENV=production", () => {
    process.env.TELEGRAPH_MODE = "mock";
    process.env.NODE_ENV = "production";
    expect(() => createTelegraphClient()).toThrow(/strictly forbidden in production/);
  });

  it("throws when in live mode but no wallet private key is configured", () => {
    delete process.env.TELEGRAPH_MODE;
    delete process.env.CHAIN_ID;
    delete process.env.USDC_ADDRESS;
    delete process.env.TELEGRAPH_ALLOW_CUSTOM_USDC;
    process.env.TELEGRAPH_PAYTO_ALLOWLIST = "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b";
    delete process.env.TELEGRAPH_WALLET_PRIVATE_KEY;
    delete process.env.metamask_private_key;
    delete process.env.OPERATOR_PRIVATE_KEY;
    expect(() => createTelegraphClient()).toThrow(/Missing wallet private key/);
  });

  it("accepts TELEGRAPH_WALLET_PRIVATE_KEY in live mode", () => {
    delete process.env.TELEGRAPH_MODE;
    delete process.env.CHAIN_ID;
    delete process.env.USDC_ADDRESS;
    delete process.env.TELEGRAPH_ALLOW_CUSTOM_USDC;
    process.env.TELEGRAPH_PAYTO_ALLOWLIST = "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b";
    delete process.env.metamask_private_key;
    delete process.env.OPERATOR_PRIVATE_KEY;
    process.env.TELEGRAPH_WALLET_PRIVATE_KEY =
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    const client = createTelegraphClient();
    expect(client.source).toBe("live");
  });

  it("throws on unsupported CHAIN_ID", () => {
    delete process.env.TELEGRAPH_MODE;
    process.env.CHAIN_ID = "1";
    expect(() => createTelegraphClient()).toThrow(/Unsupported CHAIN_ID '1'/);
    process.env.CHAIN_ID = "abc";
    expect(() => createTelegraphClient()).toThrow(/Unsupported CHAIN_ID 'abc'/);
  });

  it("throws when USDC_ADDRESS mismatches chain default unless TELEGRAPH_ALLOW_CUSTOM_USDC=true", () => {
    delete process.env.TELEGRAPH_MODE;
    process.env.CHAIN_ID = "84532";
    process.env.USDC_ADDRESS = "0xcc194e1a843B658526D0D5C431f670028582Ae17";
    delete process.env.TELEGRAPH_ALLOW_CUSTOM_USDC;
    process.env.TELEGRAPH_PAYTO_ALLOWLIST = "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b";
    process.env.TELEGRAPH_WALLET_PRIVATE_KEY =
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

    expect(() => createTelegraphClient()).toThrow(
      /0xcc194e1a843B658526D0D5C431f670028582Ae17.*0x036CbD53842c5426634e7929541eC2318f3dCF7e/
    );

    process.env.TELEGRAPH_ALLOW_CUSTOM_USDC = "true";
    expect(createTelegraphClient().source).toBe("live");
  });

  it("throws when chain is 84532 and TELEGRAPH_PAYTO_ALLOWLIST is empty", () => {
    delete process.env.TELEGRAPH_MODE;
    process.env.CHAIN_ID = "84532";
    delete process.env.USDC_ADDRESS;
    delete process.env.TELEGRAPH_PAYTO_ALLOWLIST;
    expect(() => createTelegraphClient()).toThrow(
      /Base Sepolia requires TELEGRAPH_PAYTO_ALLOWLIST/
    );
  });

  it("supports valid config for both Base Sepolia (84532) and Ethereum Sepolia (11155111) without cross-chain RPC fallback", () => {
    delete process.env.TELEGRAPH_MODE;
    delete process.env.TELEGRAPH_ALLOW_CUSTOM_USDC;
    process.env.TELEGRAPH_WALLET_PRIVATE_KEY =
      "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

    // Base Sepolia (84532)
    process.env.CHAIN_ID = "84532";
    process.env.USDC_ADDRESS = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
    process.env.TELEGRAPH_PAYTO_ALLOWLIST = "0x3624EB012B5E998BB57B6bE6C9Cfc9c4bc5eb99b";
    process.env.BASE_SEPOLIA_RPC_URL = "https://sepolia.base.org";
    process.env.SEPOLIA_RPC_URL = "https://rpc.sepolia.org";
    const baseClient = createTelegraphClient() as any;
    expect(baseClient.chainId).toBe(84532);
    expect(baseClient.network).toBe("eip155:84532");
    expect(baseClient.walletClient.transport.url).toBe("https://sepolia.base.org");

    // Ethereum Sepolia (11155111)
    process.env.CHAIN_ID = "11155111";
    process.env.USDC_ADDRESS = "0xcc194e1a843B658526D0D5C431f670028582Ae17";
    delete process.env.TELEGRAPH_PAYTO_ALLOWLIST;
    const sepoliaClient = createTelegraphClient() as any;
    expect(sepoliaClient.chainId).toBe(11155111);
    expect(sepoliaClient.network).toBe("eip155:11155111");
    expect(sepoliaClient.walletClient.transport.url).toBe("https://rpc.sepolia.org");
  });
});
