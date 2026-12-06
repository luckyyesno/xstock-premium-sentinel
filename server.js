'use strict';

// xStock Premium Sentinel — a zero-dependency Node server.
// The agent (lib/agent.js) runs monitoring cycles on a timer; this server
// only exposes its output: a plain status page plus JSON endpoints.
//   GET /              status page (latest brief, signal feed, cycle log)
//   GET /api/briefs    every retained cycle brief (text + structured JSON)
//   GET /api/signals   every retained signal, newest first
//   GET /api/cycles    the cycle log (time, assets scanned, signals, health)
//   GET /healthz       liveness probe

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./lib/config');
const agent = require('./lib/agent');

const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, value) {
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(value));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/api/briefs') return sendJson(res, agent.briefsPayload());
  if (url.pathname === '/api/signals') return sendJson(res, agent.signalsPayload());
  if (url.pathname === '/api/cycles') return sendJson(res, agent.cyclesPayload());

  if (url.pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }

  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
  });
  fs.createReadStream(file).pipe(res);
});

server.listen(config.port, () => {
  console.log(`xStock Premium Sentinel listening on http://localhost:${config.port}`);
  console.log(
    `[agent] cycle every ${Math.round(config.cycleMs / 1000)}s · threshold ±${config.thresholdPct}% · move ≥${config.movePct}pp`,
  );
  agent.start();
});
