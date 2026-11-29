export const CHAIN_NAMES: Record<number, string> = {
  84532: "Base Sepolia",
  11155111: "Ethereum Sepolia",
};

export function getConfiguredChainId(rawChainId: string | undefined = process.env.CHAIN_ID): number {
  const parsed = Number((rawChainId ?? "84532").trim());
  if (parsed === 84532 || parsed === 11155111) {
    return parsed;
  }
  return 84532;
}

export function getChainName(chainId: number): string {
  return CHAIN_NAMES[chainId] || `Chain ${chainId}`;
}

export function getChainNetworkLabel(chainId: number): string {
  return `${getChainName(chainId)} (Chain ID: ${chainId})`;
}

export function getCaip2Network(chainId: number): string {
  return `eip155:${chainId}`;
}

export function explorerTxUrl(chainId: number, txHash: string): string {
  if (chainId === 11155111) {
    return `https://sepolia.etherscan.io/tx/${txHash}`;
  }
  return `https://sepolia.basescan.org/tx/${txHash}`;
}
