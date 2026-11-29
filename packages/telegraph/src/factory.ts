import { MockTelegraphClient } from "./mock.js";
import { LiveTelegraphClient } from "./live.js";
import type { TelegraphClient } from "./client.js";

export function createTelegraphClient(): TelegraphClient {
  const mode = process.env.TELEGRAPH_MODE?.toLowerCase();
  const nodeEnv = process.env.NODE_ENV?.toLowerCase();

  if (mode === "mock") {
    if (nodeEnv === "production") {
      throw new Error("TELEGRAPH_MODE='mock' is strictly forbidden in production");
    }
    return new MockTelegraphClient();
  }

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
    rpcUrl: process.env.BASE_SEPOLIA_RPC_URL || process.env.SEPOLIA_RPC_URL,
    telegraphContract: process.env.TELEGRAPH_CONTRACT,
    usdcContract: process.env.USDC_ADDRESS || "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  });
}
