'use strict';
// multitrack-relay: RTMP 受信 -> (Enhanced Broadcasting 変換) -> 複数配信先。GUI は http://127.0.0.1:8088
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./lib/config');
const { Ingest } = require('./lib/ingest');
const { Manager } = require('./lib/destinations');
const { detectEncoders } = require('./lib/ffargs');

let cfg = config.load();
const sysLog = [];
function log(msg) {
  const line = `${new Date().toLocaleTimeString('ja-JP')} ${msg}`;
  console.log(line);
  sysLog.push(line);
  if (sysLog.length > 200) sysLog.shift();
}

let encoders = [];
let encodersReady = false;
const ingest = new Ingest(() => cfg, log);
const manager = new Manager({ ingest, getConfig: () => cfg, encoders: () => encoders });

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

function state() {
  return {
    ingest: { ...ingest.status(), port: cfg.ingest.port, app: cfg.ingest.app, key: cfg.ingest.key, hosts: ['127.0.0.1', ...lanAddresses()] },
    encoders, encodersReady,
    ffmpegPath: cfg.ffmpegPath,
    destinations: cfg.destinations.map((d) => ({ ...d, status: manager.runner(d).status() })),
    log: sysLog.slice(-50),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) reject(new Error('too large')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function send(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// 再起動が必要になる項目 (名前や有効フラグだけの変更では配信を切らない)
function streamFields(d) {
  const { name, enabled, id, ...rest } = d;
  return JSON.stringify(rest);
}

async function api(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const m = req.method;
  if (m === 'GET' && parts[1] === 'state') return send(res, 200, state());

  if (m === 'GET' && parts[1] === 'events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    const push = () => res.write(`data: ${JSON.stringify(state())}\n\n`);
    push();
    const t = setInterval(push, 1000);
    req.on('close', () => clearInterval(t));
    return;
  }

  if (m === 'PUT' && parts[1] === 'settings') {
    const b = await readBody(req);
    const port = +b.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return send(res, 400, { error: 'ポート番号が不正です' });
    const clean = (s, def) => String(s || '').replace(/[^\w\-.]/g, '') || def;
    const next = { port, app: clean(b.app, 'live'), key: clean(b.key, cfg.ingest.key) };
    const changed = JSON.stringify(next) !== JSON.stringify(cfg.ingest) || (b.ffmpegPath && b.ffmpegPath !== cfg.ffmpegPath);
    cfg.ingest = next;
    if (b.ffmpegPath) cfg.ffmpegPath = String(b.ffmpegPath);
    config.save(cfg);
    if (changed) { log('受信設定を変更しました。待ち受けを再起動します'); ingest.restart(); }
    return send(res, 200, state());
  }

  if (parts[1] === 'destinations') {
    const id = parts[2];
    const idx = cfg.destinations.findIndex((d) => d.id === id);
    if (m === 'POST' && !id) {
      const d = config.normalizeDestination({ ...(await readBody(req)), id: undefined });
      cfg.destinations.push(d);
      config.save(cfg);
      manager.replace(d, false);
      return send(res, 200, state());
    }
    if (idx < 0) return send(res, 404, { error: '配信先が見つかりません' });
    if (m === 'GET' && parts[3] === 'log') return send(res, 200, { log: manager.runner(cfg.destinations[idx]).logs });
    if (m === 'PUT') {
      const old = cfg.destinations[idx];
      const d = config.normalizeDestination({ ...old, ...(await readBody(req)), id });
      cfg.destinations[idx] = d;
      config.save(cfg);
      manager.replace(d, streamFields(d) !== streamFields(old));
      return send(res, 200, state());
    }
    if (m === 'DELETE') {
      manager.remove(id);
      cfg.destinations.splice(idx, 1);
      config.save(cfg);
      return send(res, 200, state());
    }
  }
  send(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  // 他サイトのページからの操作 (CSRF / DNS リバインディング) を拒否
  const host = (req.headers.host || '').split(':')[0];
  const origin = req.headers.origin;
  const localHost = ['127.0.0.1', 'localhost', '[', cfg.gui.host, ...lanAddresses()].some((h) => host === h || (h === '[' && host.startsWith('[')));
  if (!localHost || (origin && new URL(origin).host !== req.headers.host)) {
    res.writeHead(403);
    return res.end('forbidden');
  }
  if (url.pathname.startsWith('/api/')) {
    return api(req, res, url).catch((e) => send(res, 400, { error: e.message }));
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return fs.createReadStream(path.join(__dirname, 'public', 'index.html')).pipe(res);
  }
  res.writeHead(404);
  res.end('not found');
});

server.on('error', (e) => {
  console.error(`GUI を ${cfg.gui.host}:${cfg.gui.port} で開けません: ${e.message}`);
  process.exit(1);
});

server.listen(cfg.gui.port, cfg.gui.host, () => {
  log(`GUI: http://${cfg.gui.host}:${cfg.gui.port}`);
  log(`受信待ち: rtmp://127.0.0.1:${cfg.ingest.port}/${cfg.ingest.app}  (キーは GUI に表示)`);
  ingest.start();
  detectEncoders(cfg.ffmpegPath).then((list) => {
    encoders = list;
    encodersReady = true;
    log(`使えるエンコーダー: ${list.join(', ') || 'なし (ffmpeg を確認してください)'}`);
  });
});

function shutdown() {
  manager.stopAll();
  ingest.stop();
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
