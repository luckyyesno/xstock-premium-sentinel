'use strict';

const { fetchJson } = require('./http');
const { tickerOverrides } = require('./config');

// Underlying US equity prices come from Yahoo Finance's public chart API.
// No key is required; a browser User-Agent is. `regularMarketPrice` is the
// live price while the US market is open and the last close when it is not —
// exactly the reference an xStock premium needs.

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

async function fetchUnderlying(ticker) {
  const url =
    `https://query2.finance.yahoo.com/v8/finance/chart/` +
    `${encodeURIComponent(ticker)}?interval=1d&range=5d`;
  const data = await fetchJson(url, {
    headers: { 'User-Agent': UA },
    retries: 2,
    source: 'yahoo',
  });
  const result = data && data.chart && data.chart.result && data.chart.result[0];
  const meta = result && result.meta;
  if (!meta || typeof meta.regularMarketPrice !== 'number') {
    throw new Error(`Yahoo: no price for ${ticker}`);
  }
  return {
    ticker,
    price: meta.regularMarketPrice,
    currency: meta.currency || 'USD',
    exchange: meta.exchangeName || null,
    asOf: meta.regularMarketTime
      ? new Date(meta.regularMarketTime * 1000).toISOString()
      : new Date().toISOString(),
  };
}

// Derive the underlying ticker from a CoinGecko coin: symbol minus the
// trailing X, with explicit overrides (see config). Wrapped variants
// (WSPYX, WQQQX, WNVDAX) wrap the same underlying as their base token.
function deriveTicker(coin) {
  if (Object.prototype.hasOwnProperty.call(tickerOverrides, coin.id)) {
    return tickerOverrides[coin.id];
  }
  let t = (coin.symbol || '').toUpperCase();
  if (t.endsWith('X')) t = t.slice(0, -1);
  if (coin.id.startsWith('wrapped-') && t.startsWith('W')) t = t.slice(1);
  return t || null;
}

module.exports = { fetchUnderlying, deriveTicker };
