'use strict';
// 配信先ごとの ffmpeg プロセス管理。
//   copy   : 受信したものをそのまま転送
//   ladder : 手動で決めたラダーでエンコード (2 本以上ならマルチトラック eRTMP)
//   twitch : GetClientConfiguration でサービスが決めたラダーでエンコード
// 「有効」かつ「受信中」のあいだだけ動き、落ちたら間隔を空けて再接続する。
const { spawn } = require('child_process');
const { BpmInjector } = require('./bpm');
const ff = require('./ffargs');
const { getClientConfiguration } = require('./twitch');

const MAX_BACKLOG = 64 * 1024 * 1024;
const MAX_RETRY = 25;

function joinUrl(url, key) {
  if (!key) return url;
  if (url.includes('{key}')) return url.replace('{key}', key);
  return url.replace(/\/+$/, '') + '/' + key;
}

function redact(text, secrets) {
  let s = String(text);
  for (const k of secrets) if (k && k.length >= 4) s = s.split(k).join('****');
  return s;
}

class Runner {
  constructor(dest, ctx) {
    this.dest = dest;
    this.ctx = ctx; // { ingest, getConfig, encoders() }
    this.state = 'idle'; // idle | waiting | starting | live | retrying | error
    this.message = '';
    this.logs = [];
    this.stats = null;
    this.tracks = [];
    this.encoder = '';
    this.procs = [];
    this.gen = 0; // 起動世代。古いプロセスのイベントを無視するため
    this.retries = 0;
    this.since = 0;
    this.secrets = [dest.key];
  }

  log(line) {
    const s = redact(line, this.secrets).trim();
    if (!s) return;
    this.logs.push(`${new Date().toLocaleTimeString('ja-JP')} ${s}`);
    if (this.logs.length > 300) this.logs.splice(0, this.logs.length - 300);
  }

  // 設定や受信状態が変わったら呼ぶ。あるべき状態に合わせる
  sync() {
    const want = this.dest.enabled && this.ctx.ingest.state === 'live';
    const running = this.procs.length > 0 || this.state === 'starting' || this.state === 'retrying';
    if (want && !running) {
      this.retries = 0;
      this.start();
    } else if (!want) {
      if (running) this.stop();
      this.state = this.dest.enabled ? 'waiting' : 'idle';
      if (!this.dest.enabled) this.message = '';
    }
  }

  async start() {
    const gen = ++this.gen;
    clearTimeout(this.timer);
    this.state = 'starting';
    this.message = '';
    this.stats = null;
    const d = this.dest;
    const { ingest } = this.ctx;
    const cfg = this.ctx.getConfig();
    const input = { width: 1920, height: 1080, fps: 60, ...(ingest.info || {}) };
    try {
      let plan;
      if (d.mode === 'copy') {
        if (!d.url) throw new Error('配信先 URL が未入力です');
        this.tracks = [{ label: '入力そのまま' }];
        this.encoder = 'copy';
        plan = { direct: ff.copyArgs(joinUrl(d.url, d.key)) };
      } else {
        let spec;
        if (d.mode === 'twitch') {
          this.log('自動構成を取得中…');
          spec = await getClientConfiguration(d, input);
          if (gen !== this.gen) return;
          if (spec.warning) this.log('サービスからの警告: ' + spec.warning);
          this.secrets.push(spec.url.split('/app/')[1]?.split('?')[0]);
        } else {
          if (!d.url) throw new Error('配信先 URL が未入力です');
          if (!d.ladder.length) throw new Error('ラダー (画質の段) が 1 つもありません');
          spec = { ladder: d.ladder, keyint: d.keyint, codec: d.encoder.startsWith('hevc') || d.encoder === 'libx265' ? 'hevc' : 'h264',
            audioBitrate: d.audioBitrate, url: joinUrl(d.url, d.key) };
        }
        const encoder = ff.pickEncoder(d.encoder, spec.codec, this.ctx.encoders());
        this.encoder = encoder;
        this.tracks = spec.ladder.map((r) => ({ label: `${r.width}x${r.height} ${r.fps || input.fps}fps ${r.bitrate}kbps` }));
        this.log(`エンコーダー ${encoder} / ${this.tracks.map((t) => t.label).join(' | ')}`);
        const base = { ladder: spec.ladder, codec: spec.codec, encoder, srcFps: Math.round(input.fps) || 30,
          keyint: spec.keyint, audioBitrate: spec.audioBitrate, hasAudio: !!input.acodec };
        plan = d.bpm
          ? { encode: ff.ladderArgs({ ...base, out: 'pipe:1' }), push: ff.flvPushArgs(spec.url) }
          : { direct: ff.ladderArgs({ ...base, out: spec.url }) };
      }
      this._launch(gen, cfg.ffmpegPath, plan);
    } catch (e) {
      if (gen !== this.gen) return;
      this.log('開始できません: ' + e.message);
      this._failed(gen, e.message);
    }
  }

  _launch(gen, ffmpeg, plan) {
    const { ingest } = this.ctx;
    const main = spawn(ffmpeg, plan.direct || plan.encode, { stdio: ['pipe', plan.encode ? 'pipe' : 'ignore', 'pipe'], windowsHide: true });
    this.procs = [main];
    let pusher = null;
    if (plan.encode) {
      pusher = spawn(ffmpeg, plan.push, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
      this.procs.push(pusher);
      const injector = new BpmInjector();
      main.stdout.pipe(injector).pipe(pusher.stdin);
      pusher.stdin.on('error', () => {});
      this._watchStderr(pusher, gen, false);
      pusher.on('error', (e) => this.log('ffmpeg(送出): ' + e.message));
      pusher.on('close', () => { if (gen === this.gen) main.kill(); });
    }
    this._watchStderr(main, gen, true);
    main.stdin.on('error', () => {});
    main.on('error', (e) => this.log('ffmpeg: ' + e.message));

    const feed = (buf) => {
      if (main.stdin.destroyed || !main.stdin.writable) return;
      if (main.stdin.writableLength > MAX_BACKLOG) {
        this.log('処理が追いつかずバッファがあふれました。再起動します');
        this.message = 'エンコードが追いついていません';
        main.kill();
        return;
      }
      main.stdin.write(buf);
    };
    feed(ingest.snapshot());
    ingest.on('data', feed);
    this.feed = feed;

    main.on('close', (code) => {
      ingest.off('data', feed);
      if (pusher && pusher.exitCode === null) {
        pusher.stdin.end();
        setTimeout(() => pusher.exitCode === null && pusher.kill(), 3000);
      }
      if (gen !== this.gen) return;
      this.procs = [];
      this.log(`ffmpeg が終了しました (code ${code})`);
      this._failed(gen, this.message || this.lastError || `ffmpeg が終了しました (code ${code})`);
    });
  }

  _watchStderr(proc, gen, isMain) {
    let buf = '';
    proc.stderr.on('data', (c) => {
      buf += c.toString();
      const lines = buf.split(/[\r\n]+/);
      buf = lines.pop();
      for (const line of lines) {
        if (gen !== this.gen) return;
        const m = isMain && line.match(/frame=\s*(\d+)\s+fps=\s*([\d.]+).*?bitrate=\s*([\d.]+)kbits\/s.*?speed=\s*([\d.]+)x/);
        if (m) {
          this.stats = { frame: +m[1], fps: +m[2], kbps: Math.round(+m[3]), speed: +m[4] };
          if (this.state === 'starting' && +m[1] > 0) {
            this.state = 'live';
            this.since = Date.now();
            this.message = '';
            this.retries = 0;
            this.log('配信を開始しました');
          }
        } else if (line.trim() && !/^\s*(Stream mapping|Press \[q\]|Input #|Output #|Metadata:|Duration:|encoder\s*:|Program \d|service_|Side data:|CPB properties|Stream #|\w+:default ->|Last message repeated)/.test(line)) {
          if (/error|failed|refused|denied|invalid|cannot|unable|broken pipe/i.test(line)) this.lastError = redact(line.trim(), this.secrets).slice(0, 300);
          this.log(line);
        }
      }
    });
  }

  _failed(gen, message) {
    if (gen !== this.gen) return;
    const want = this.dest.enabled && this.ctx.ingest.state === 'live';
    if (!want) { this.state = this.dest.enabled ? 'waiting' : 'idle'; return; }
    this.message = message;
    this.lastError = '';
    if (++this.retries > MAX_RETRY) {
      this.state = 'error';
      this.log('再接続の上限に達しました。設定を確認して入れ直してください');
      return;
    }
    const delay = Math.min(2000 * 2 ** (this.retries - 1), 60000);
    this.state = 'retrying';
    this.log(`${Math.round(delay / 1000)} 秒後に再接続します (${this.retries}/${MAX_RETRY})`);
    this.timer = setTimeout(() => { if (gen === this.gen) this.start(); }, delay);
  }

  stop() {
    this.gen++;
    clearTimeout(this.timer);
    if (this.feed) this.ctx.ingest.off('data', this.feed);
    const procs = this.procs;
    this.procs = [];
    this.stats = null;
    if (procs.length) this.log('停止しました');
    for (const p of procs) {
      try { p.stdin.end(); } catch { /* 既に閉じている */ }
      setTimeout(() => p.exitCode === null && p.kill(), 3000);
    }
  }

  status() {
    return { state: this.state, message: this.message, stats: this.state === 'live' ? this.stats : null,
      tracks: this.tracks, encoder: this.encoder, since: this.state === 'live' ? this.since : 0, retries: this.retries };
  }
}

class Manager {
  constructor(ctx) {
    this.ctx = ctx;
    this.runners = new Map();
    ctx.ingest.on('live', () => this.syncAll());
    ctx.ingest.on('end', () => this.syncAll());
  }

  runner(dest) {
    let r = this.runners.get(dest.id);
    if (!r) this.runners.set(dest.id, (r = new Runner(dest, this.ctx)));
    return r;
  }

  syncAll() {
    for (const d of this.ctx.getConfig().destinations) this.runner(d).sync();
  }

  // 設定が書き換わったとき: 動作中なら止めて新しい設定で入れ直す
  replace(dest, restart) {
    const r = this.runner(dest);
    r.dest = dest;
    r.secrets = [dest.key];
    if (restart) r.stop();
    r.sync();
  }

  remove(id) {
    const r = this.runners.get(id);
    if (r) { r.dest = { ...r.dest, enabled: false }; r.stop(); }
    this.runners.delete(id);
  }

  stopAll() {
    for (const r of this.runners.values()) r.stop();
  }
}

module.exports = { Manager };
