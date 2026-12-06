'use strict';

const path = require('node:path');

// Central configuration. Everything has a keyless default: the agent must
// run with zero environment variables set.

// CoinGecko key tiers. A key is useless without knowing which API host and
// header it belongs to:
//   demo (Demo / free keys)  -> public host, `x-cg-demo-api-key` header
//   pro  (Analyst / paid)    -> pro host,    `x-cg-pro-api-key` header
// With no key at all the app stays keyless on the public host.
const coingeckoApiKey = process.env.COINGECKO_API_KEY || '';
const coingeckoTier = process.env.COINGECKO_API_TIER === 'pro' ? 'pro' : 'demo';
const coingeckoPro = Boolean(coingeckoApiKey) && coingeckoTier === 'pro';

function num(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

module.exports = {
  port: Number(process.env.PORT || 8790),

  // Local data directory (mint cache + cycle history). Override with
  // DATA_DIR on hosts where only some paths are writable.
  dataDir: process.env.DATA_DIR || path.join(__dirname, '..', 'data'),

  // Optional CoinGecko API key + tier (see above). The Analyst key handed
  // out for the Long Tail hackathon is a pro-tier key: set
  // COINGECKO_API_TIER=pro alongside it and the agent switches host +
  // header with no code change.
  coingeckoApiKey,
  coingeckoTier,
  coingeckoBase: coingeckoPro
    ? 'https://pro-api.coingecko.com/api/v3'
    : 'https://api.coingecko.com/api/v3',
  coingeckoCategory: 'xstocks-ecosystem',

  // Solana JSON-RPC endpoint (keyless public cluster by default).
  solanaRpcUrl: process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',

  // Agent cadence and signal rules.
  cycleMs: num('CYCLE_MS', 300_000), // one monitoring cycle every 5 minutes
  thresholdPct: num('PREMIUM_THRESHOLD_PCT', 2), // rule (a): |premium| >= this
  movePct: num('MOVE_THRESHOLD_PCT', 1), // rule (c): |Δpremium| >= this many pp

  // How many xStocks (by market cap) the agent scans each cycle, and for
  // how many of them it resolves the Solana mint + on-chain supply.
  trackCount: 30,
  detailCount: 20,

  // Cycle history retention: 7 days, pruned on every save.
  historyKeepMs: 7 * 24 * 3600_000,

  // Underlying-ticker overrides, keyed by CoinGecko coin id.
  // Default derivation: symbol.toUpperCase() minus the trailing "X"
  // (TSLAX -> TSLA, NVDAX -> NVDA, SPYX -> SPY, QQQX -> QQQ, GLDX -> GLD).
  // `null` means "no public underlying exists — never fabricate one".
  tickerOverrides: {
    // SpaceX and Anthropic are private companies. Yahoo happens to have
    // unrelated listings under SPCX/ANT, so deriving a ticker would produce
    // a plausible-looking but fake premium. Explicitly none.
    'spacex-xstocks': null,
    'anthropic-xstock': null,
    // SK Hynix trades in Seoul; Yahoo carries it as 000660.KS in KRW.
    // We surface the price for reference but do not compute a USD premium.
    'sk-hynix-xstock': '000660.KS',
  },
};
