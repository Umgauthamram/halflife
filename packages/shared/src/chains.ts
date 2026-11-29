export const CHAIN_NAMES: Record<number, string> = {
  84532: "Base Sepolia",
  11155111: "Ethereum Sepolia",
};

export function getChainName(chainId: number): string {
  return CHAIN_NAMES[chainId] || `Chain ${chainId}`;
}

export function getChainNetworkLabel(chainId: number): string {
  return `${getChainName(chainId)} (Chain ID: ${chainId})`;
}

export function getCaip2Network(chainId: number): string {
  return `eip155:${chainId}`;
}
