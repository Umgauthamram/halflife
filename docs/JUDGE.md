# Half-Life Governor: Judge & Reviewer Evaluation Guide

**Hackathon Track**: Track 01 — Apps & Agents  
**Commercial Mission**: Mission 09: Personal Agent  
**Target Network**: Base Sepolia (`eip155:84532`, Chain ID: `84532`)  
**Live Production URL**: [https://halflifes.vercel.app](https://halflifes.vercel.app)  
**Public Atlas**: [https://halflifes.vercel.app/atlas](https://halflifes.vercel.app/atlas)  
**Public Dataset & Merkle Root**: [https://halflifes.vercel.app/api/public/dataset](https://halflifes.vercel.app/api/public/dataset)  
**Telegraph Node URL**: `http://13.237.89.59:7148`  
**Telegraph Base Sepolia USDC**: `0x036CbD53842c5426634e7929541eC2318f3dCF7e`  

> **Scope & Intent Note:** Half-Life performs no external actions on the user's behalf; it only returns answers and decisions. Any external effect remains the operator's explicit decision. Intent names must match the live node catalogue (`FX_NOW_EUR`, `WEATHER_CHECK_TEMPERATURE`, `SANCTIONS_SCREENING_MATCH_GENERAL`); unknown names can return HTTP 200 with a null schema and are rejected by Half-Life.

---

## Acceptance Criteria Checklist (Season II Rules)

| Requirement | Description | How to Verify |
| :--- | :--- | :--- |
| **01. Run it** | Run the app or agent with a new, realistic input | Run the quickstart script or cURL against `/api/v1/ask` |
| **02. Check it** | Check the useful result | Governor returns answer, action (`buy` or `reuse`), and exact cost |
| **03. Inspect it** | Inspect real Telegraph request & transaction evidence | Check the on-chain Sepolia tx on Etherscan and cryptographic receipt hash |
| **04. Break it** | Test a reasonable failure case | Attempt a call exceeding budget cap or with an active kill-switch |
| **05. Reproduce it** | Follow instructions to reproduce end-to-end | Step-by-step instructions below with zero manual setup |

---

## 01. Run It (New Realistic Input)

You can test Half-Life in two ways:
1. **Directly via cURL against the deployed production API**
2. **Locally via Node / TypeScript script with your own credentials**

### Reviewer Credential Access
In accordance with zero-trust security and our evidence-honesty policy:
- To test the live deployed API, reviewers sign in via Google OAuth at `https://halflifes.vercel.app/login` and generate a live agent API key in `/app/agents/new`.
- Alternatively, reviewers can run locally by configuring `metamask_private_key` (or `TELEGRAPH_PRIVATE_KEY`) in `.env` funded with Sepolia testnet USDC (`0xcc194e1a843B658526D0D5C431f670028582Ae17`), or request a temporary evaluator credential from the team.
- The public dashboard, Freshness Atlas (`/atlas`), and dataset endpoints (`/api/public/dataset`) require no credentials.

### Option A: Direct API Call via cURL
Run this in any terminal using your generated agent key:

```bash
curl -X POST https://halflifes.vercel.app/api/v1/ask \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_AGENT_API_KEY" \
  -d '{
    "intent": "FX_NOW_EUR",
    "params": { "currency": "EUR" },
    "stake": 100,
    "requestId": "judge_eval_'$(date +%s)'"
  }'
```

### Option B: Local CLI Execution
Clone and run the standalone verification script with your testnet private key:

```bash
git clone https://github.com/Umgauthamram/halflife.git
cd halflife
pnpm install
pnpm tsx scripts/first-purchase.ts
```

---

## 02. Check It (Useful Result)

When you make a call to `/api/v1/ask`, the response includes structured fields reflecting the Governor's mathematical decision:

### Response Schema & Expected Fields

| Field Name | Type | Description |
| :--- | :--- | :--- |
| `action` | `"buy"` \| `"reuse"` \| `"refuse"` | Decision executed by the Governor |
| `reason` | `string` | Mathematical rationale (drift vs noise floor vs stake) |
| `answer` | `any` | Validated response payload from Telegraph miner or cache |
| `priceUsdc` | `number` | Amount in USDC charged ($0.000 for reuse) |
| `capitalSaved` | `number` | Cumulative capital saved if answer was reused |
| `txHash` | `string` (optional) | On-chain settlement transaction hash on Sepolia (for buys) |
| `receiptHash` | `string` | Cryptographic SHA-256 hash of the execution receipt |
| `signalHash` | `string` | Telegraph miner verification signal hash |
| `minerId` | `string` | Assigned miner identifier |
| `minerName` | `string` | Descriptive name of the miner |
| `verification` | `string` | On-chain settlement status (`"confirmed"` \| `"unverified"` \| `"failed"`) |
| `ageSeconds` | `number` | Age of the answer in seconds (for reused answers) |

1. **Fresh Buy (`action: "buy"`):** Returned when no cached answer exists, or when expected loss from staleness ($\text{Stake} \times \text{Drift}$) exceeds the fresh purchase price AND drift exceeds the miner noise floor.
2. **Economic Reuse (`action: "reuse"`):** Returned when an existing answer is within the empirical half-life window where expected drift $\le$ miner noise floor. The caller pays $0.000 USDC.

### Miner selection policy
The Atlas sampler prefers code-mapped miners (`mapping === "code"`) over LLM-mapped miners, skips incompatible (`compatible === false`) and cooled-down miners, and supports optional per-intent `prefer`/`exclude` overrides via `SAMPLER_MINER_OVERRIDES`. Reciprocal FX answers are quarantined as `unit_mismatch` (`valueNorm: null`) outside the dataset and calibration, and the Atlas records which `minerId` and `minerMapping` were sampled.

---

## 03. Inspect It (Real Telegraph Evidence)

Every purchase is settled through Telegraph's x402 v2 protocol on **Base Sepolia (`eip155:84532`)**.

1. **Verify On-Chain Settlement**:
   - **Base Sepolia settlement:** TO BE FILLED BY OPERATOR (Basescan link)
   - **Earlier settlement on Ethereum Sepolia (Nov 16)**:
     [https://sepolia.etherscan.io/tx/0xbf283485aacb2e2964bf53fbd7eba05e080e710a77a756711a3f596a78989c1b](https://sepolia.etherscan.io/tx/0xbf283485aacb2e2964bf53fbd7eba05e080e710a77a756711a3f596a78989c1b)
   - **Payment Asset (Base Sepolia)**: `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (USDC)
   - **Amount**: `0.010 USDC`
2. **Inspect the Ledger**:
   Navigate to `/app/ledger` to view every transaction, block confirmation, miner rank, and receipt hash.
3. **Verify Dataset Merkle Root**:
   Query `GET https://halflifes.vercel.app/api/public/dataset` to inspect the Merkle tree anchoring all raw samples.

---

## 04. Break It (Failure Modes & Safety)

Test reasonable failure cases to verify Half-Life's resilience and budget protection.

### Test A: Budget Exceeded (Per-Ask Cap)
Attempt to spend more than the agent's configured maximum ask cap:

```bash
curl -X POST https://halflifes.vercel.app/api/v1/ask \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_AGENT_API_KEY" \
  -d '{
    "intent": "FX_NOW_EUR",
    "params": { "currency": "EUR" },
    "stake": 100,
    "maxPriceUsdc": 0.001,
    "requestId": "break_cap_'$(date +%s)'"
  }'
```
**Expected Outcome**: Request is rejected (`400 Bad Request` or `action: "refuse"` with budget explanation), and $0.00 USDC is spent.

### Test B: Blocked / Compromised API Key
1. Go to Dashboard -> API Key Access -> Click **Block Key** (confirm with "delete").
2. Try repeating the cURL query.
**Expected Outcome**: Immediate `403 Forbidden` (`Agent is currently paused by kill switch`).

### Test C: Miner Error / `failed_paid` Handling
When an external miner fails after payment authorization:
- Half-Life records `outcome: "failed_paid"`.
- The reserved in-flight budget is reconciled safely.
- `failed_paid` is **never** cached as a valid answer.

---

## 05. Reproduce It

To run the complete test suite locally:

```bash
# 1. Install dependencies
pnpm install

# 2. Run unit & integration test suite across all 8 packages
pnpm test

# 3. Verify side-by-side benchmark reproducibility
pnpm --filter @half-life/bench test
```

All automated test suites verify deterministic math, EIP-712 payment signatures, and isotonic decay curves.
