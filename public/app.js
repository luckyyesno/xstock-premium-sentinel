'use strict';

// Status page: renders the agent's own output (briefs, signals, cycle log)
// from its JSON endpoints. No market data is fetched by the browser — the
// agent did that server-side, and this page just shows what it concluded.

function el(tag, text, cls) {
  const e = document.createElement(tag);
  if (text != null) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function fmtTime(ts) {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

async function refresh() {
  let briefs, signals, cycles;
  try {
    [briefs, signals, cycles] = await Promise.all([
      fetch('/api/briefs').then((r) => r.json()),
      fetch('/api/signals').then((r) => r.json()),
      fetch('/api/cycles').then((r) => r.json()),
    ]);
  } catch {
    document.getElementById('agent-meta').textContent =
      'Could not reach the agent API — retrying…';
    return;
  }

  document.getElementById('rule-threshold').textContent = briefs.thresholdPct;
  document.getElementById('rule-move').textContent = signals.movePct;

  const latest = briefs.briefs[0];
  const meta = document.getElementById('agent-meta');
  if (latest) {
    meta.textContent =
      `Last cycle: ${fmtTime(latest.ts)} · US market ${latest.market.open ? 'OPEN' : 'CLOSED'} ` +
      `(${latest.market.nyTime}) · cycle every ${Math.round(briefs.cycleMs / 1000)}s · ` +
      `${briefs.briefs.length} brief(s) retained`;
    document.getElementById('latest-brief').textContent = latest.text;
  }

  // Signal feed
  const feed = document.getElementById('signal-feed');
  feed.replaceChildren();
  if (!signals.signals.length) {
    feed.append(el('li', 'No signals recorded yet.', 'empty'));
  } else {
    for (const s of signals.signals.slice(0, 50)) {
      const li = el('li');
      li.append(el('span', fmtTime(s.ts), 'when'));
      li.append(el('span', s.type, `badge badge-${s.type}`));
      li.append(el('span', s.message));
      feed.append(li);
    }
  }

  // Cycle log
  const tbody = document.querySelector('#cycle-log tbody');
  tbody.replaceChildren();
  if (!cycles.cycles.length) {
    const tr = el('tr');
    const td = el('td', 'No cycles recorded yet.', 'empty');
    td.colSpan = 6;
    tr.append(td);
    tbody.append(tr);
  } else {
    for (const c of cycles.cycles.slice(0, 20)) {
      const tr = el('tr');
      tr.append(el('td', fmtTime(c.ts)));
      tr.append(el('td', String(c.assetsScanned)));
      tr.append(el('td', String(c.signalsFound)));
      for (const src of ['coingecko', 'yahoo', 'solana']) {
        tr.append(el('td', c.sources[src], c.sources[src] === 'ok' ? 'ok' : 'bad'));
      }
      tbody.append(tr);
    }
  }

  // Earlier briefs (collapsed)
  const older = document.getElementById('older-briefs');
  older.replaceChildren();
  const rest = briefs.briefs.slice(1, 6);
  if (!rest.length) {
    older.append(el('p', 'None yet.', 'empty'));
  } else {
    for (const b of rest) {
      const d = el('details');
      d.append(el('summary', `${fmtTime(b.ts)} — ${b.signalCount} signal(s)`));
      d.append(el('pre', b.text));
      older.append(d);
    }
  }
}

refresh();
setInterval(refresh, 30_000);
