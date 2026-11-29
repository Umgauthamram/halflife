import { MockTelegraphClient } from "./mock.js";
import { LiveTelegraphClient } from "./live.js";
import type { TelegraphClient } from "./client.js";

const CHAIN_DEFAULTS: Record<number, { usdc: string }> = {
  84532: { usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" },
  11155111: { usdc: "0xcc194e1a843B658526D0D5C431f670028582Ae17" },
};

export function createTelegraphClient(): TelegraphClient {
  const mode = process.env.TELEGRAPH_MODE?.toLowerCase();
  const nodeEnv = process.env.NODE_ENV?.toLowerCase();

  if (mode === "mock") {
    if (nodeEnv === "production") {
      throw new Error("TELEGRAPH_MODE='mock' is strictly forbidden in production");
    }
    return new MockTelegraphClient();
  }

  const rawChainId = (process.env.CHAIN_ID ?? "84532").trim();
  const chainId = Number(rawChainId);
  if (!Number.isInteger(chainId) || (chainId !== 84532 && chainId !== 11155111)) {
    throw new Error(
      `Unsupported CHAIN_ID '${rawChainId}'. Only Base Sepolia (84532) and Ethereum Sepolia (11155111) are supported.`
    );
  }

  const expectedUsdc = CHAIN_DEFAULTS[chainId].usdc;
  const envUsdc = process.env.USDC_ADDRESS?.trim();
  const allowCustomUsdc = process.env.TELEGRAPH_ALLOW_CUSTOM_USDC?.toLowerCase() === "true";
  const usdcContract = envUsdc || expectedUsdc;
  if (envUsdc && envUsdc.toLowerCase() !== expectedUsdc.toLowerCase() && !allowCustomUsdc) {
    throw new Error(
      `USDC_ADDRESS '${envUsdc}' does not match expected default '${expectedUsdc}' for chain ${chainId}. Set TELEGRAPH_ALLOW_CUSTOM_USDC="true" to override.`
    );
  }

  const payToAllowlist = (process.env.TELEGRAPH_PAYTO_ALLOWLIST || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (chainId === 84532 && payToAllowlist.length === 0) {
    throw new Error(
      "Base Sepolia requires TELEGRAPH_PAYTO_ALLOWLIST (payee from the node's 402; verify it with an official source before setting)"
    );
  }

  const rpcUrl =
    chainId === 84532
      ? process.env.BASE_SEPOLIA_RPC_URL?.trim() || undefined
      : process.env.SEPOLIA_RPC_URL?.trim() || undefined;

  const rawPk =
    process.env.TELEGRAPH_WALLET_PRIVATE_KEY ||
    process.env.metamask_private_key ||
    process.env.OPERATOR_PRIVATE_KEY ||
    "";
  const pk = (rawPk.startsWith("0x") ? rawPk : `0x${rawPk}`) as `0x${string}`;

  if (!pk || pk === "0x") {
    throw new Error(
      "Missing wallet private key (TELEGRAPH_WALLET_PRIVATE_KEY or metamask_private_key) for live Telegraph client"
    );
  }

  return new LiveTelegraphClient({
    nodeUrl: process.env.TELEGRAPH_NODE_URL || "http://13.237.89.59:7148",
    privateKey: pk,
    chainId,
    rpcUrl,
    telegraphContract: process.env.TELEGRAPH_CONTRACT,
    usdcContract,
    payToAllowlist,
  });
}
