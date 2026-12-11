'use strict';
// Twitch Enhanced Broadcasting / Amazon IVS Multitrack Video の自動構成 API (GetClientConfiguration)。
// ストリームキーと PC の構成を送ると、サービスが「送るべきラダー」と接続先を返す。
const os = require('os');
const { execFile } = require('child_process');

let gpuCache = null;

function queryGpus() {
  if (gpuCache) return Promise.resolve(gpuCache);
  if (process.platform !== 'win32') return Promise.resolve((gpuCache = []));
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_VideoController | Select-Object Name,DriverVersion,PNPDeviceID,AdapterRAM | ConvertTo-Json -Compress'],
    { windowsHide: true, timeout: 15000 }, (err, stdout) => {
      let list = [];
      try {
        const j = JSON.parse(stdout);
        list = (Array.isArray(j) ? j : [j]).map((g) => {
          const ven = /VEN_([0-9A-F]{4})/i.exec(g.PNPDeviceID || '');
          const dev = /DEV_([0-9A-F]{4})/i.exec(g.PNPDeviceID || '');
          if (!ven || !dev) return null;
          const gpu = { model: g.Name || 'Unknown', vendor_id: parseInt(ven[1], 16), device_id: parseInt(dev[1], 16), driver_version: g.DriverVersion || '0' };
          if (g.AdapterRAM > 0) gpu.dedicated_video_memory = g.AdapterRAM;
          return gpu;
        }).filter(Boolean);
      } catch { /* GPU 情報なしで続行 */ }
      resolve((gpuCache = list));
    });
  });
}

async function buildRequest(dest, input) {
  const cpus = os.cpus();
  const rel = os.release().split('.'); // 例: 10.0.26200
  const fps = [24, 25, 30, 48, 50, 60].reduce((a, b) => (Math.abs(b - (input.fps || 60)) < Math.abs(a - (input.fps || 60)) ? b : a));
  const t = dest.twitch;
  const preferences = {
    canvas_width: input.width, canvas_height: input.height,
    width: input.width, height: input.height,
    framerate: { numerator: fps, denominator: 1 },
    composition_gpu_index: 0,
    vod_track_audio: false,
  };
  if (t.maxTracks > 0) preferences.maximum_video_tracks = t.maxTracks;
  if (t.maxBitrate > 0) preferences.maximum_streaming_bandwidth = t.maxBitrate;
  return {
    service: 'IVS',
    schema_version: t.schemaVersion,
    authentication: dest.key,
    stream_attempt_start_time: new Date().toISOString(),
    client: { name: t.clientName, version: t.clientVersion, supported_codecs: t.allowHevc ? ['h264', 'h265'] : ['h264'] },
    capabilities: {
      cpu: { name: cpus[0]?.model || 'Unknown CPU', logical_cores: cpus.length || 1, speed: cpus[0]?.speed || 1 },
      memory: { total: os.totalmem(), free: os.freemem() },
      gaming_features: { game_dvr_allowed: false, hags_enabled: false },
      gpu: await queryGpus(),
      system: {
        name: process.platform === 'win32' ? 'Windows' : os.type(),
        version: os.release(), release: os.version ? os.version() : os.release(),
        build: +rel[2] || 0, revision: '0', bits: 64, arm: process.arch.startsWith('arm'),
      },
    },
    preferences,
  };
}

function stripHtml(s) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

// 戻り値: { ladder, codec, audioBitrate, url, warning }
async function getClientConfiguration(dest, input) {
  if (!dest.key) throw new Error('ストリームキーが未入力です');
  const body = await buildRequest(dest, input);
  let res;
  try {
    res = await fetch(dest.twitch.apiUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    throw new Error(`自動構成 API に接続できません: ${e.message}`);
  }
  const text = await res.text();
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`自動構成 API が HTTP ${res.status} を返しました: ${text.slice(0, 200)}`); }
  if (j.status?.result === 'error') throw new Error(`サービスに拒否されました: ${stripHtml(j.status.html_en_us)}`);
  if (!res.ok) throw new Error(`自動構成 API が HTTP ${res.status} を返しました: ${text.slice(0, 200)}`);
  const encs = j.encoder_configurations || [];
  if (!encs.length) throw new Error('サービスからエンコード構成が返りませんでした');

  const isHevc = (c) => /hevc|h265/i.test(c.type || '');
  if (encs.some((c) => /av1/i.test(c.type || ''))) throw new Error('サービスが AV1 を要求しましたが未対応です');
  const ladder = encs.map((c) => ({
    width: c.width, height: c.height,
    fps: c.framerate ? c.framerate.numerator / (c.framerate.denominator || 1) : 0,
    bitrate: c.settings?.bitrate || 3000,
    profile: ['baseline', 'main', 'high'].includes(c.settings?.profile) ? c.settings.profile : 'high',
    bf: c.settings?.bf || 0,
  }));
  const keyint = encs[0].settings?.keyint_sec || 2;

  const ep = (j.ingest_endpoints || []).find((e) => e.protocol === 'RTMPS') || (j.ingest_endpoints || [])[0];
  if (!ep) throw new Error('サービスから接続先が返りませんでした');
  let url = ep.url_template.replace('{stream_key}', ep.authentication || dest.key);
  if (j.meta?.config_id) url += (url.includes('?') ? '&' : '?') + 'clientConfigId=' + encodeURIComponent(j.meta.config_id);

  return {
    ladder, keyint, url,
    codec: encs.some(isHevc) ? 'hevc' : 'h264',
    audioBitrate: j.audio_configurations?.live?.[0]?.settings?.bitrate || dest.audioBitrate,
    warning: j.status?.result === 'warning' ? stripHtml(j.status.html_en_us) : '',
  };
}

module.exports = { getClientConfiguration, buildRequest };
