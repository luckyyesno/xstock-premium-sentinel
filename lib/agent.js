'use strict';

const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const coingecko = require('./coingecko');
const yahoo = require('./yahoo');
const solana = require('./solana');
const { sleep } = require('./http');

// xStock Premium Sentinel — the monitoring agent.
//
// Every cycle it pulls the top-30 xStocks from CoinGecko, prices their
// underlyings on Yahoo Finance, reads token supply from Solana mainnet,
// computes each asset's premium, evaluates the signal rules against the
// previous cycle, and writes a plain-language brief. Everything the brief
// says is computed from the numbers fetched in that cycle — if a source
// fails, the brief says so instead of filling the gap.

const DATA_DIR = config.dataDir;
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const MINTS_FILE = path.join(DATA_DIR, 'mints.json');

// ---------------------------------------------------------------------------
// Persistence (cycle history + mint cache survive restarts; both are caches,
// never hard dependencies — a read-only filesystem degrades to memory-only).
// ---------------------------------------------------------------------------

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  } catch (err) {
    console.error(`[agent] could not persist ${file}: ${err.message}`);
  }
}

const mints = loadJson(MINTS_FILE, {}); // coinId -> solana mint | null
let cycles = loadJson(HISTORY_FILE, []); // cycle records, oldest first
if (!Array.isArray(cycles)) cycles = [];

const solanaData = new Map(); // mint -> { supply, supplyAt }

function pruneHistory() {
  const cutoff = Date.now() - config.historyKeepMs;
  cycles = cycles.filter((c) => Date.parse(c.ts) >= cutoff);
}

// ---------------------------------------------------------------------------
// US market hours: regular session 09:30–16:00 America/New_York, Mon–Fri.
// (Exchange holidays are not modelled; the label says "regular hours".)
// ---------------------------------------------------------------------------

function marketStatus(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  const weekday = get('weekday');
  const minutes = Number(get('hour')) * 60 + Number(get('minute'));
  const isWeekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'].includes(weekday);
  const open = isWeekday && minutes >= 9 * 60 + 30 && minutes < 16 * 60;
  return { open, nyTime: `${weekday} ${get('hour')}:${get('minute')} ET` };
}

// ---------------------------------------------------------------------------
// Formatting helpers (briefs are plain text; keep numbers unambiguous).
// ---------------------------------------------------------------------------

function fmtPct(v) {
  if (v == null || !Number.isFinite(v)) return 'n/a';
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}
function fmtPrice(v) {
  if (v == null || !Number.isFinite(v)) return 'n/a';
  return `$${v >= 1 ? v.toFixed(2) : v.toFixed(4)}`;
}
function fmtInt(v) {
  if (v == null || !Number.isFinite(v)) return 'n/a';
  return Math.round(v).toLocaleString('en-US');
}
function word(v) {
  // "premium" when positive, "discount" when negative.
  return v >= 0 ? 'premium' : 'discount';
}

// ---------------------------------------------------------------------------
// Mint resolution (background, like the radar): CoinGecko detail calls are
// rate-limited, so resolve the top-20 mints one at a time with wide spacing
// and cache them on disk.
// ---------------------------------------------------------------------------

let mintLoopRunning = false;
async function resolveMints(markets) {
  if (mintLoopRunning) return;
  mintLoopRunning = true;
  try {
    const targets = markets
      .slice(0, config.detailCount)
      .filter((c) => !(c.id in mints));
    for (const coin of targets) {
      try {
        mints[coin.id] = await coingecko.fetchSolanaMint(coin.id);
      } catch (err) {
        console.error(`[mints] ${coin.id}: ${err.message}`);
        await sleep(10_000);
        continue;
      }
      saveJson(MINTS_FILE, mints);
      await sleep(6_500);
    }
  } finally {
    mintLoopRunning = false;
  }
}

// ---------------------------------------------------------------------------
// One monitoring cycle.
// ---------------------------------------------------------------------------

async function runCycle() {
  const startedAt = Date.now();
  const ts = new Date(startedAt).toISOString();
  const market = marketStatus(new Date(startedAt));
  const sources = {
    coingecko: { ok: false, at: null, error: null },
    yahoo: { ok: false, at: null, error: null },
    solana: { ok: false, at: null, error: null },
  };

  // 1. CoinGecko markets — the core source. Without it there is nothing to
  //    compute; the cycle still writes an honest brief and tries again next
  //    cycle.
  let markets = null;
  try {
    markets = await coingecko.fetchMarkets();
    sources.coingecko = { ok: true, at: new Date().toISOString(), error: null };
  } catch (err) {
    sources.coingecko.error = String(err.message || err);
    console.log(`[cycle] coingecko failed: ${sources.coingecko.error}`);
  }

  if (!markets) {
    const cycle = {
      ts,
      durationMs: Date.now() - startedAt,
      market,
      assetsScanned: 0,
      premiums: {},
      meta: {},
      signals: [],
      changedLine: 'No comparison: this cycle produced no premium data.',
      sources,
      briefText: [
        'xStock Premium Sentinel — cycle brief',
        `${ts} · US market ${market.open ? 'OPEN' : 'CLOSED'} (${market.nyTime})`,
        '',
        `CoinGecko FAILED this cycle (${sources.coingecko.error}). ` +
          'No token data was fetched, so no premiums were computed and no ' +
          'signals were evaluated. The agent will retry on the next cycle.',
        '',
        'Sources: CoinGecko FAILED · Yahoo Finance not queried · Solana RPC not queried.',
        'Data powered by CoinGecko API.',
      ].join('\n'),
    };
    cycles.push(cycle);
    pruneHistory();
    saveJson(HISTORY_FILE, cycles);
    return cycle;
  }

  const tracked = markets.slice(0, config.trackCount);

  // Kick off mint resolution in the background (needed for Solana supply).
  resolveMints(markets).catch((err) => console.error('[mints]', err));

  // 2. Yahoo underlyings for every tracked asset that has one.
  const tickers = new Map();
  for (const coin of tracked) {
    const t = yahoo.deriveTicker(coin);
    if (t) tickers.set(t, true);
  }
  const quotes = new Map();
  const quoteErrors = new Map();
  const list = [...tickers.keys()];
  for (let i = 0; i < list.length; i += 4) {
    await Promise.all(
      list.slice(i, i + 4).map(async (ticker) => {
        try {
          quotes.set(ticker, await yahoo.fetchUnderlying(ticker));
        } catch (err) {
          quoteErrors.set(ticker, String(err.message || err));
        }
      }),
    );
  }
  if (quotes.size > 0) {
    sources.yahoo = { ok: true, at: new Date().toISOString(), error: null };
  } else if (list.length > 0) {
    sources.yahoo.error = quoteErrors.values().next().value || 'no quotes returned';
  }

  // 3. Solana supply for the tracked mints that are already resolved.
  const supplyTargets = tracked
    .slice(0, config.detailCount)
    .map((c) => ({ coin: c, mint: mints[c.id] }))
    .filter((x) => x.mint);
  let supplyOk = 0;
  for (const { mint } of supplyTargets) {
    try {
      const s = await solana.fetchTokenSupply(mint);
      solanaData.set(mint, { supply: s.supply, supplyAt: new Date().toISOString() });
      supplyOk++;
    } catch (err) {
      if (!sources.solana.error) sources.solana.error = String(err.message || err);
    }
    await sleep(300);
  }
  if (supplyOk > 0) {
    sources.solana = { ok: true, at: new Date().toISOString(), error: null };
  } else if (supplyTargets.length === 0) {
    sources.solana.error = 'no Solana mint addresses resolved yet (resolution in progress)';
  }

  // 4. Premiums.
  const premiums = {}; // coinId -> pct | null
  const meta = {}; // coinId -> { symbol, name, tokenPrice, ticker, underlyingPrice }
  for (const coin of tracked) {
    const ticker = yahoo.deriveTicker(coin);
    const quote = ticker ? quotes.get(ticker) : null;
    let premiumPct = null;
    if (quote && quote.currency === 'USD' && coin.tokenPrice != null) {
      premiumPct = (coin.tokenPrice / quote.price - 1) * 100;
    }
    premiums[coin.id] = premiumPct;
    meta[coin.id] = {
      symbol: coin.symbol,
      name: coin.name,
      tokenPrice: coin.tokenPrice,
      ticker: ticker || null,
      underlyingPrice: quote ? quote.price : null,
    };
  }
  const pricedCount = Object.values(premiums).filter((v) => v != null).length;

  // 5. Signals vs the most recent previous cycle that has premium data.
  const prev = [...cycles]
    .reverse()
    .find((c) => c.premiums && Object.values(c.premiums).some((v) => v != null));
  const signals = [];
  for (const coin of tracked) {
    const cur = premiums[coin.id];
    if (cur == null) continue;
    const m = meta[coin.id];
    const base = {
      ts,
      coinId: coin.id,
      symbol: coin.symbol,
      name: coin.name,
      premiumPct: cur,
      prevPremiumPct: prev ? prev.premiums[coin.id] ?? null : null,
      tokenPrice: m.tokenPrice,
      underlyingTicker: m.ticker,
      underlyingPrice: m.underlyingPrice,
    };
    // (a) threshold breach
    if (Math.abs(cur) >= config.thresholdPct) {
      signals.push({
        ...base,
        type: 'threshold',
        deltaPct: null,
        message:
          `${coin.symbol} trades at a ${fmtPct(cur)} ${word(cur)} — beyond the ` +
          `±${config.thresholdPct}% alert threshold (token ${fmtPrice(m.tokenPrice)} vs ` +
          `${m.ticker} ${fmtPrice(m.underlyingPrice)}).`,
      });
    }
    if (prev && base.prevPremiumPct != null) {
      const before = base.prevPremiumPct;
      const delta = cur - before;
      // (b) sign flip
      if (before !== 0 && cur !== 0 && Math.sign(before) !== Math.sign(cur)) {
        signals.push({
          ...base,
          type: 'flip',
          deltaPct: delta,
          message:
            `${coin.symbol} premium flipped sign, from ${fmtPct(before)} to ` +
            `${fmtPct(cur)} since the previous cycle.`,
        });
      }
      // (c) large move
      if (Math.abs(delta) >= config.movePct) {
        signals.push({
          ...base,
          type: 'move',
          deltaPct: delta,
          message:
            `${coin.symbol} premium moved ${delta >= 0 ? '+' : ''}${delta.toFixed(2)}pp in one cycle, ` +
            `from ${fmtPct(before)} to ${fmtPct(cur)}.`,
        });
      }
    }
  }

  // 6. "What changed" — one line, computed from the same comparison base.
  let changedLine;
  if (!prev) {
    changedLine =
      'First cycle with premium data — no previous cycle to compare against.';
  } else {
    const comparable = tracked
      .map((c) => c.id)
      .filter((id) => premiums[id] != null && prev.premiums[id] != null);
    if (comparable.length === 0) {
      changedLine = `No assets were priced in both this cycle and the last data cycle (${prev.ts}).`;
    } else {
      let biggest = null;
      let widened = 0;
      let narrowed = 0;
      for (const id of comparable) {
        const d = premiums[id] - prev.premiums[id];
        if (!biggest || Math.abs(d) > Math.abs(biggest.delta)) {
          biggest = { id, delta: d, from: prev.premiums[id], to: premiums[id] };
        }
        if (Math.abs(premiums[id]) > Math.abs(prev.premiums[id])) widened++;
        else if (Math.abs(premiums[id]) < Math.abs(prev.premiums[id])) narrowed++;
      }
      const bm = meta[biggest.id];
      if (Math.abs(biggest.delta) < 0.005) {
        changedLine =
          `Premiums were essentially unchanged since the previous cycle ` +
          `(largest move: ${bm.symbol}, ${fmtPct(biggest.from)} → ${fmtPct(biggest.to)}). ` +
          `${comparable.length} assets were priced in both cycles.`;
      } else {
        const widenedAbs = Math.abs(biggest.to) > Math.abs(biggest.from);
        changedLine =
          `Biggest mover: ${bm.symbol} ${word(biggest.to)} ${widenedAbs ? 'widened' : 'narrowed'} ` +
          `by ${Math.abs(biggest.delta).toFixed(2)}pp (${fmtPct(biggest.from)} → ${fmtPct(biggest.to)}). ` +
          `Of ${comparable.length} assets priced in both cycles, ${widened} premiums widened and ${narrowed} narrowed.`;
      }
    }
  }

  // 7. The brief (plain text). Every number above comes from this cycle's
  //    fetches or the persisted previous cycle — nothing else.
  const lines = [];
  lines.push('xStock Premium Sentinel — cycle brief');
  lines.push(`${ts} · US market ${market.open ? 'OPEN' : 'CLOSED'} (${market.nyTime})`);
  lines.push('');
  lines.push(
    `Scanned ${tracked.length} xStocks from CoinGecko; premiums computed for ${pricedCount}. ` +
      `${signals.length} signal${signals.length === 1 ? '' : 's'} fired this cycle.`,
  );
  lines.push('');
  if (signals.length) {
    lines.push('SIGNALS');
    for (const s of signals) lines.push(`• [${s.type}] ${s.message}`);
  } else {
    const priced = tracked.filter((c) => premiums[c.id] != null);
    if (priced.length) {
      const top = priced.reduce((a, b) =>
        Math.abs(premiums[a.id]) >= Math.abs(premiums[b.id]) ? a : b,
      );
      lines.push(
        `No signals this cycle. Largest absolute premium: ${top.symbol} at ` +
          `${fmtPct(premiums[top.id])} (inside the ±${config.thresholdPct}% threshold).`,
      );
    } else {
      lines.push('No signals this cycle — no premiums could be computed.');
    }
  }
  lines.push('');
  lines.push('WHAT CHANGED SINCE LAST CYCLE');
  lines.push(changedLine);
  lines.push('');
  lines.push('SOURCES');
  lines.push(
    `CoinGecko: OK (markets fetched ${sources.coingecko.at}). ` +
      `Yahoo Finance: ${sources.yahoo.ok ? `OK (${quotes.size}/${list.length} underlyings priced)` : `FAILED (${sources.yahoo.error})`}. ` +
      `Solana RPC: ${
        sources.solana.ok
          ? `OK (supply read for ${supplyOk}/${supplyTargets.length} resolved mints)`
          : `UNAVAILABLE (${sources.solana.error})`
      }.`,
  );
  // Supply context for signal assets, when the chain gave us numbers.
  const supplyNotes = [];
  for (const s of signals) {
    const mint = mints[s.coinId];
    const sd = mint ? solanaData.get(mint) : null;
    if (sd && sd.supply != null) {
      supplyNotes.push(`${s.symbol} on-chain supply on Solana: ${fmtInt(sd.supply)} tokens`);
    }
  }
  if (supplyNotes.length) {
    lines.push(`On-chain context — ${[...new Set(supplyNotes)].join('; ')}.`);
  }
  lines.push('Data powered by CoinGecko API.');

  const cycle = {
    ts,
    durationMs: Date.now() - startedAt,
    market,
    assetsScanned: tracked.length,
    premiums,
    meta,
    signals,
    changedLine,
    sources,
    briefText: lines.join('\n'),
  };
  cycles.push(cycle);
  pruneHistory();
  saveJson(HISTORY_FILE, cycles);
  console.log(
    `[cycle] ${ts} scanned=${cycle.assetsScanned} priced=${pricedCount} signals=${signals.length} ` +
      `(${Math.round(cycle.durationMs / 1000)}s)`,
  );
  return cycle;
}

// ---------------------------------------------------------------------------
// API payloads
// ---------------------------------------------------------------------------

function briefsPayload() {
  return {
    generatedAt: new Date().toISOString(),
    cycleMs: config.cycleMs,
    thresholdPct: config.thresholdPct,
    briefs: [...cycles].reverse().map((c) => ({
      ts: c.ts,
      market: c.market,
      assetsScanned: c.assetsScanned,
      signalCount: c.signals.length,
      text: c.briefText,
      signals: c.signals,
      sources: c.sources,
    })),
  };
}

function signalsPayload() {
  const all = [];
  for (const c of cycles) for (const s of c.signals) all.push(s);
  all.sort((a, b) => (a.ts < b.ts ? 1 : -1));
  return {
    generatedAt: new Date().toISOString(),
    thresholdPct: config.thresholdPct,
    movePct: config.movePct,
    signals: all,
  };
}

function cyclesPayload() {
  return {
    generatedAt: new Date().toISOString(),
    cycles: [...cycles].reverse().map((c) => ({
      ts: c.ts,
      durationMs: c.durationMs,
      assetsScanned: c.assetsScanned,
      signalsFound: c.signals.length,
      sources: {
        coingecko: c.sources.coingecko.ok ? 'ok' : 'failed',
        yahoo: c.sources.yahoo.ok ? 'ok' : 'failed',
        solana: c.sources.solana.ok ? 'ok' : 'unavailable',
      },
    })),
  };
}

// ---------------------------------------------------------------------------
// Boot: first cycle runs immediately, then on the configured cadence.
// ---------------------------------------------------------------------------

let cycleRunning = false;
async function tick() {
  if (cycleRunning) {
    console.log('[cycle] previous cycle still running — skipping this tick');
    return;
  }
  cycleRunning = true;
  try {
    await runCycle();
  } catch (err) {
    console.error('[cycle] unexpected failure:', err);
  } finally {
    cycleRunning = false;
  }
}

let started = false;
function start() {
  if (started) return;
  started = true;
  pruneHistory();
  tick();
  setInterval(tick, config.cycleMs);
}

module.exports = { start, briefsPayload, signalsPayload, cyclesPayload, marketStatus };
