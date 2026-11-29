import { getConfiguredChainId } from "@half-life/shared";

export const PUBLIC_DATASET_FILTER = {
  source: "live",
  verification: "confirmed",
  valueNorm: { $ne: null },
  minerId: { $not: /^miner_/ },
} as const;

export function getPublicDatasetFilter(chainId: number = getConfiguredChainId()) {
  return {
    ...PUBLIC_DATASET_FILTER,
    chainId,
  };
}

export interface DatasetSampleCandidate {
  chainId?: unknown;
  source?: unknown;
  verification?: unknown;
  valueNorm?: unknown;
  minerId?: unknown;
}

/**
 * In-memory equivalent of PUBLIC_DATASET_FILTER for unit testing and row validation.
 */
export function filterPublicDatasetRows<T extends DatasetSampleCandidate>(rows: T[]): T[] {
  return rows.filter(
    (row) =>
      row.source === PUBLIC_DATASET_FILTER.source &&
      row.verification === PUBLIC_DATASET_FILTER.verification &&
      row.valueNorm !== null &&
      row.valueNorm !== undefined &&
      typeof row.minerId === "string" &&
      !PUBLIC_DATASET_FILTER.minerId.$not.test(row.minerId)
  );
}

/**
 * Chain-scoped dataset filter: excludes rows without chainId or from another chain.
 */
export function filterPublicDatasetRowsForChain<T extends DatasetSampleCandidate>(
  rows: T[],
  chainId: number = getConfiguredChainId()
): T[] {
  return filterPublicDatasetRows(rows).filter((row) => row.chainId === chainId);
}
