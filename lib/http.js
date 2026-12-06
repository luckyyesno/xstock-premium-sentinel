'use strict';

// Small JSON-over-HTTP helper built on the global fetch (Node >= 18).
// Retries transient failures (429 / 5xx / network) with backoff so a single
// rate-limit response never surfaces as an empty dashboard, and logs every
// upstream failure to stdout (status + URL) — on a host like Render those
// logs are the only visibility into a throttled upstream.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function describe(err) {
  if (err && err.status) return `HTTP ${err.status}`;
  return String((err && err.message) || err);
}

// Options:
//   headers, timeoutMs — as before
//   retries            — retry count with the default exponential backoff
//   retryDelays        — explicit array of wait times (ms) between attempts;
//                        its length is the retry count. Used for CoinGecko,
//                        whose public rate limits need long, patient waits.
//   source             — short label ('coingecko', 'yahoo', …) for log lines
async function fetchJson(url, { headers = {}, timeoutMs = 20_000, retries = 3, retryDelays = null, source = 'upstream' } = {}) {
  const maxRetries = Array.isArray(retryDelays) ? retryDelays.length : retries;
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { headers, signal: ctrl.signal });
      clearTimeout(timer);
      if (res.status === 429 || res.status >= 500) {
        const err = new Error(`HTTP ${res.status} for ${url}`);
        err.status = res.status;
        const retryAfter = Number(res.headers.get('retry-after'));
        if (Number.isFinite(retryAfter) && retryAfter > 0) {
          err.retryAfterMs = Math.min(120_000, retryAfter * 1000);
        }
        throw err;
      }
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} for ${url}`);
        err.status = res.status;
        err.permanent = res.status >= 400 && res.status < 500;
        throw err;
      }
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      const willRetry = !err.permanent && attempt < maxRetries;
      let waitMs = 0;
      if (willRetry) {
        waitMs = Array.isArray(retryDelays)
          ? retryDelays[attempt]
          : Math.min(30_000, 2_000 * 2 ** attempt) + Math.random() * 500;
        if (err.retryAfterMs) waitMs = Math.max(waitMs, err.retryAfterMs);
      }
      console.log(
        `[upstream] ${source} GET ${url} -> ${describe(err)} ` +
          `(attempt ${attempt + 1}/${maxRetries + 1}` +
          (willRetry ? `, retrying in ${Math.round(waitMs / 1000)}s)` : ', giving up for this cycle)'),
      );
      if (!willRetry) break;
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

module.exports = { fetchJson, sleep };
