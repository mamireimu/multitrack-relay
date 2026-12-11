'use strict';
// 設定ファイル (config.json) の読み書き。ストリームキーを含むので .gitignore 済み。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FILE = process.env.MTR_CONFIG || path.join(__dirname, '..', 'config.json');

const DEFAULT_TWITCH = {
  apiUrl: 'https://ingest.twitch.tv/api/v3/GetClientConfiguration',
  schemaVersion: '2024-06-04',
  clientName: 'multitrack-relay',
  clientVersion: '0.1.0',
  maxTracks: 0, // 0 = サービス任せ
  maxBitrate: 0, // kbps, 0 = サービス任せ
  allowHevc: false,
};

function defaults() {
  return {
    gui: { host: '127.0.0.1', port: 8088 },
    ffmpegPath: 'ffmpeg',
    ingest: { port: 1935, app: 'live', key: crypto.randomBytes(8).toString('hex') },
    destinations: [],
  };
}

function normalizeDestination(d = {}) {
  const mode = ['copy', 'ladder', 'twitch'].includes(d.mode) ? d.mode : 'copy';
  const num = (v, def, min = 0) => (Number.isFinite(+v) && +v >= min ? +v : def);
  return {
    id: d.id || crypto.randomBytes(4).toString('hex'),
    name: String(d.name || '新しい配信先').slice(0, 80),
    enabled: !!d.enabled,
    mode,
    url: String(d.url || '').trim(),
    key: String(d.key || '').trim(),
    encoder: String(d.encoder || 'auto'),
    bpm: d.bpm === undefined ? mode === 'twitch' : !!d.bpm,
    audioBitrate: num(d.audioBitrate, 160, 32),
    keyint: num(d.keyint, 2, 1),
    ladder: (Array.isArray(d.ladder) ? d.ladder : []).slice(0, 6).map((r) => ({
      width: num(r.width, 1280, 64),
      height: num(r.height, 720, 64),
      fps: num(r.fps, 0), // 0 = 入力と同じ
      bitrate: num(r.bitrate, 3000, 50),
      profile: ['baseline', 'main', 'high'].includes(r.profile) ? r.profile : 'high',
      bf: num(r.bf, 0),
    })),
    twitch: { ...DEFAULT_TWITCH, ...(d.twitch || {}) },
  };
}

function load() {
  let cfg = defaults();
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    cfg = { ...cfg, ...raw, gui: { ...cfg.gui, ...raw.gui }, ingest: { ...cfg.ingest, ...raw.ingest } };
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('config.json を読めませんでした。既定値で起動します:', e.message);
  }
  cfg.destinations = (cfg.destinations || []).map(normalizeDestination);
  return cfg;
}

function save(cfg) {
  const tmp = FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
  fs.renameSync(tmp, FILE);
}

module.exports = { load, save, normalizeDestination, FILE };
