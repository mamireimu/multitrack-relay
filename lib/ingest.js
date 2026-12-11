'use strict';
// RTMP 受信。ffmpeg を listen モードで起動し、受けた映像/音声を無変換で MPEG-TS にして
// stdout から受け取り、各配信先プロセスへ分配する (途中参加できるよう直近 GOP をキャッシュ)。
const { spawn } = require('child_process');
const { EventEmitter } = require('events');

const TS = 188;
const VIDEO_PID = 0x100; // ffmpeg mpegts muxer の最初のストリーム
const PMT_PID = 0x1000;
const CACHE_LIMIT = 96 * 1024 * 1024;

class Ingest extends EventEmitter {
  constructor(getConfig, log) {
    super();
    this.setMaxListeners(100);
    this.getConfig = getConfig;
    this.log = log;
    this.state = 'stopped'; // stopped | listening | live | error
    this.message = '';
    this.info = null;
    this.proc = null;
    this.rest = Buffer.alloc(0);
    this.pat = null;
    this.pmt = null;
    this.gop = [];
    this.gopBytes = 0;
    this.bytes = 0;
    this.liveSince = 0;
    this.rate = { t: Date.now(), bytes: 0, kbps: 0 };
    this.stopping = false;
  }

  start() {
    this.stopping = false;
    this._spawn();
  }

  restart() {
    if (this.proc) this.proc.kill();
    else this._spawn();
  }

  stop() {
    this.stopping = true;
    clearTimeout(this.timer);
    if (this.proc) this.proc.kill();
  }

  _spawn() {
    clearTimeout(this.timer);
    const cfg = this.getConfig();
    const { port, app, key } = cfg.ingest;
    const url = `rtmp://0.0.0.0:${port}/${app}/${key}`;
    const args = [
      '-hide_banner', '-loglevel', 'info', '-nostats',
      '-f', 'flv', '-listen', '1', '-i', url,
      '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
      '-f', 'mpegts', '-flush_packets', '1', 'pipe:1',
    ];
    this.info = null;
    this.rest = Buffer.alloc(0);
    this.pat = this.pmt = null;
    this.gop = [];
    this.gopBytes = 0;
    this.state = 'listening';
    this.message = '';
    let lastErr = '';
    const proc = spawn(cfg.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;

    proc.on('error', (e) => {
      lastErr = e.code === 'ENOENT' ? `ffmpeg が見つかりません (${cfg.ffmpegPath})` : e.message;
    });
    proc.stdout.on('data', (chunk) => this._onData(chunk));
    let errBuf = '';
    proc.stderr.on('data', (c) => {
      errBuf += c.toString();
      const lines = errBuf.split(/[\r\n]+/);
      errBuf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        this._parseInfo(line);
        if (/error|failed|cannot|unable/i.test(line)) lastErr = line.trim();
      }
    });
    proc.on('close', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      const wasLive = this.state === 'live';
      if (wasLive) {
        this.state = 'listening';
        this.log('受信が終了しました');
        this.emit('end');
      }
      if (this.stopping) { this.state = 'stopped'; return; }
      if (!wasLive && code !== 0 && lastErr) {
        this.state = 'error';
        this.message = lastErr;
      }
      this.timer = setTimeout(() => this._spawn(), wasLive ? 300 : 3000);
    });
  }

  _parseInfo(line) {
    const v = line.match(/Stream #0:\d+.*Video: (\w+).*?, (\d{2,5})x(\d{2,5})/);
    if (v && !this.info?.vcodec) {
      const fps = line.match(/([\d.]+) fps/) || line.match(/([\d.]+) tbr/);
      this.info = { ...(this.info || {}), vcodec: v[1], width: +v[2], height: +v[3], fps: fps ? Math.round(+fps[1] * 100) / 100 : 0 };
    }
    const a = line.match(/Stream #0:\d+.*Audio: (\w+).*?, (\d+) Hz, (\w+)/);
    if (a && !this.info?.acodec) this.info = { ...(this.info || {}), acodec: a[1], sampleRate: +a[2], channels: a[3] };
  }

  _onData(chunk) {
    if (this.state !== 'live') {
      this.state = 'live';
      this.liveSince = Date.now();
      this.bytes = 0;
      this.rate = { t: Date.now(), bytes: 0, kbps: 0 };
      const i = this.info || {};
      this.log(`受信開始: ${i.vcodec || '?'} ${i.width || '?'}x${i.height || '?'} ${i.fps || '?'}fps / ${i.acodec || '音声なし'}`);
      this.emit('live');
    }
    // 188 バイト境界に揃える
    let buf = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const usable = buf.length - (buf.length % TS);
    this.rest = buf.subarray(usable);
    if (!usable) return;
    buf = buf.subarray(0, usable);
    this.bytes += buf.length;

    // 直近 GOP のキャッシュ (映像 PID のランダムアクセス点で切り直す)
    let segStart = 0;
    for (let p = 0; p < buf.length; p += TS) {
      if (buf[p] !== 0x47) continue;
      const pid = ((buf[p + 1] & 0x1f) << 8) | buf[p + 2];
      if (pid === 0) this.pat = buf.subarray(p, p + TS);
      else if (pid === PMT_PID) this.pmt = buf.subarray(p, p + TS);
      else if (pid === VIDEO_PID && (buf[p + 3] & 0x20) && buf[p + 4] > 0 && (buf[p + 5] & 0x40)) {
        if (p > segStart) this._cache(buf.subarray(segStart, p));
        this.gop = [];
        this.gopBytes = 0;
        if (this.pat) this._cache(this.pat);
        if (this.pmt) this._cache(this.pmt);
        segStart = p;
      }
    }
    this._cache(buf.subarray(segStart));
    this.emit('data', buf);
  }

  _cache(b) {
    if (this.gopBytes + b.length > CACHE_LIMIT) return;
    this.gop.push(b);
    this.gopBytes += b.length;
  }

  // 新しく参加する配信先へ最初に渡すデータ (PAT/PMT + 直近キーフレームから現在まで)
  snapshot() {
    return Buffer.concat(this.gop);
  }

  status() {
    const now = Date.now();
    if (now - this.rate.t >= 1000) {
      this.rate.kbps = Math.round(((this.bytes - this.rate.bytes) * 8) / (now - this.rate.t));
      this.rate.t = now;
      this.rate.bytes = this.bytes;
    }
    return {
      state: this.state,
      message: this.message,
      info: this.state === 'live' ? this.info : null,
      kbps: this.state === 'live' ? this.rate.kbps : 0,
      since: this.state === 'live' ? this.liveSince : 0,
    };
  }
}

module.exports = { Ingest };
