import { describe, expect, it } from "vitest";
import { explorerTxUrl, getChainName, getChainNetworkLabel, getConfiguredChainId } from "./chains.js";

describe("chains helpers", () => {
  it("returns Basescan URL for 84532 and Etherscan URL for 11155111", () => {
    const hash = "0xabc123";
    expect(explorerTxUrl(84532, hash)).toBe("https://sepolia.basescan.org/tx/0xabc123");
    expect(explorerTxUrl(11155111, hash)).toBe("https://sepolia.etherscan.io/tx/0xabc123");
  });

  it("formats chain name and network label per chain", () => {
    expect(getChainName(84532)).toBe("Base Sepolia");
    expect(getChainName(11155111)).toBe("Ethereum Sepolia");
    expect(getChainNetworkLabel(84532)).toBe("Base Sepolia (Chain ID: 84532)");
    expect(getChainNetworkLabel(11155111)).toBe("Ethereum Sepolia (Chain ID: 11155111)");
    expect(getConfiguredChainId(undefined)).toBe(84532);
    expect(getConfiguredChainId("11155111")).toBe(11155111);
  });
});
