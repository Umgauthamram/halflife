import { createPublicClient, http, formatEther, formatUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import * as dotenv from "dotenv";

dotenv.config();

const rawPk = process.env.TELEGRAPH_WALLET_PRIVATE_KEY || process.env.metamask_private_key || "";
const pk = (rawPk.startsWith("0x") ? rawPk : `0x${rawPk}`) as `0x${string}`;

const account = privateKeyToAccount(pk);
console.log("Wallet Address:", account.address);

const rpcUrl = process.env.BASE_SEPOLIA_RPC_URL || process.env.SEPOLIA_RPC_URL || "https://sepolia.base.org";
const client = createPublicClient({
  chain: baseSepolia,
  transport: http(rpcUrl),
});

async function main() {
  const balance = await client.getBalance({ address: account.address });
  console.log("Base Sepolia ETH Balance:", formatEther(balance), "ETH");

  const erc20Abi = [
    {
      name: "balanceOf",
      type: "function",
      stateMutability: "view",
      inputs: [{ name: "account", type: "address" }],
      outputs: [{ name: "balance", type: "uint256" }],
    },
  ] as const;

  for (const usdcAddr of [
    "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  ] as const) {
    try {
      const usdcBal = await client.readContract({
        address: usdcAddr,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [account.address],
      });
      console.log(`USDC (${usdcAddr}) Balance:`, formatUnits(usdcBal, 6), "USDC");
    } catch (e: any) {
      console.log(`USDC (${usdcAddr}) Error:`, e.message);
    }
  }
}

main().catch(console.error);
