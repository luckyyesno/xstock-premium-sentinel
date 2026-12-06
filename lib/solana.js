'use strict';

const config = require('./config');

// Solana mainnet JSON-RPC (keyless public endpoint). For each xStock mint:
//   - getTokenSupply          -> how many tokens exist on Solana
//   - getTokenLargestAccounts -> holder concentration (top-20 share)
// The public endpoint rate-limits getTokenLargestAccounts aggressively, so
// callers treat it as best-effort: failures are surfaced as "unavailable",
// never replaced with invented numbers.

let rpcId = 0;

async function rpcCall(method, params) {
  let res;
  try {
    res = await fetch(config.solanaRpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    });
  } catch (err) {
    console.log(
      `[upstream] solana POST ${config.solanaRpcUrl} ${method} -> ${err.message}`,
    );
    throw err;
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data || data.error) {
    const msg = data && data.error ? data.error.message : `HTTP ${res.status}`;
    const err = new Error(`Solana RPC ${method}: ${msg}`);
    err.status =
      res.status === 429 || (data && data.error && data.error.code === 429) ? 429 : 502;
    console.log(
      `[upstream] solana POST ${config.solanaRpcUrl} ${method} -> ${msg} (HTTP ${res.status})`,
    );
    throw err;
  }
  return data.result && data.result.value;
}

async function fetchTokenSupply(mint) {
  const v = await rpcCall('getTokenSupply', [mint]);
  if (!v || v.uiAmount == null) throw new Error('Solana: no supply value');
  return { supply: v.uiAmount, rawAmount: v.amount, decimals: v.decimals };
}

async function fetchTop20SharePct(mint, rawSupplyAmount) {
  const accounts = await rpcCall('getTokenLargestAccounts', [mint]);
  if (!Array.isArray(accounts) || !rawSupplyAmount) {
    throw new Error('Solana: no largest-accounts value');
  }
  const top = accounts.reduce((sum, a) => sum + BigInt(a.amount), 0n);
  const total = BigInt(rawSupplyAmount);
  if (total === 0n) throw new Error('Solana: zero supply');
  return Number((top * 10000n) / total) / 100;
}

module.exports = { fetchTokenSupply, fetchTop20SharePct };
