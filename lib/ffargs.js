'use strict';
// ffmpeg の引数組み立てと、使えるエンコーダーの検出。
const { spawn } = require('child_process');

const ENCODERS = {
  h264: ['h264_nvenc', 'h264_amf', 'h264_qsv', 'libx264'],
  hevc: ['hevc_nvenc', 'hevc_amf', 'hevc_qsv', 'libx265'],
};
const ALL = [...ENCODERS.h264, ...ENCODERS.hevc];

function tryEncoder(ffmpeg, enc) {
  return new Promise((resolve) => {
    const p = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30',
      '-frames:v', '5', '-pix_fmt', 'yuv420p', '-c:v', enc, '-f', 'null', '-',
    ], { stdio: 'ignore', windowsHide: true });
    const t = setTimeout(() => p.kill(), 15000);
    p.on('error', () => { clearTimeout(t); resolve(false); });
    p.on('close', (code) => { clearTimeout(t); resolve(code === 0); });
  });
}

// 実際に 5 フレームだけエンコードして、動くものだけを返す
async function detectEncoders(ffmpeg) {
  const ok = await Promise.all(ALL.map((e) => tryEncoder(ffmpeg, e)));
  return ALL.filter((_, i) => ok[i]);
}

function pickEncoder(requested, codec, available) {
  const family = ENCODERS[codec] || ENCODERS.h264;
  if (requested && requested !== 'auto' && family.includes(requested)) return requested;
  if (requested && requested !== 'auto') {
    // 指定が別コーデック用なら同じベンダーのものに読み替える (例: h264_nvenc -> hevc_nvenc)
    const vendor = requested.split('_')[1];
    const same = family.find((e) => vendor && e.endsWith('_' + vendor));
    if (same) return same;
  }
  return family.find((e) => available.includes(e)) || family[family.length - 1];
}

function videoArgs(enc, i, r, fps, keyint) {
  const s = `:v:${i}`;
  const gop = Math.max(1, Math.round(fps * keyint));
  const br = `${r.bitrate}k`;
  const a = [`-c${s}`, enc, `-b${s}`, br, `-maxrate${s}`, br, `-bufsize${s}`, `${r.bitrate * 2}k`,
    `-g${s}`, String(gop), `-bf${s}`, String(r.bf || 0),
    `-force_key_frames${s}`, `expr:gte(t,n_forced*${keyint})`];
  const hevc = enc.startsWith('hevc') || enc === 'libx265';
  const profile = hevc ? 'main' : r.profile || 'high';
  if (enc === 'libx264') {
    a.push(`-preset${s}`, 'veryfast', `-profile${s}`, profile, `-keyint_min${s}`, String(gop),
      `-x264-params${s}`, 'nal-hrd=cbr:scenecut=0');
  } else if (enc === 'libx265') {
    a.push(`-preset${s}`, 'veryfast', `-x265-params${s}`, `scenecut=0:keyint=${gop}:min-keyint=${gop}:log-level=error`);
  } else if (enc.endsWith('_nvenc')) {
    a.push(`-preset${s}`, 'p5', `-tune${s}`, 'hq', `-rc${s}`, 'cbr', `-profile${s}`, profile,
      `-forced-idr${s}`, '1', `-no-scenecut${s}`, '1', `-strict_gop${s}`, '1');
  } else if (enc.endsWith('_amf')) {
    a.push(`-usage${s}`, 'transcoding', `-rc${s}`, 'cbr', `-profile${s}`, profile, `-forced_idr${s}`, '1');
  } else if (enc.endsWith('_qsv')) {
    a.push(`-profile${s}`, profile, `-forced_idr${s}`, '1');
  }
  return a;
}

// 無変換リレー: MPEG-TS (stdin) -> FLV/RTMP
function copyArgs(outUrl) {
  return ['-hide_banner', '-loglevel', 'info', '-stats', '-f', 'mpegts', '-i', 'pipe:0',
    '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-f', 'flv', '-flvflags', 'no_duration_filesize', outUrl];
}

// ラダーエンコード: 複数の映像トラック + 音声 1 本を 1 つの FLV に入れる。
// ffmpeg の FLV muxer は 2 本目以降の映像を Enhanced RTMP の Multitrack(OneTrack) パケットで書く。
function ladderArgs({ ladder, codec, encoder, srcFps, keyint, audioBitrate, hasAudio, out }) {
  const n = ladder.length;
  const labels = ladder.map((_, i) => `[s${i}]`).join('');
  const chains = ladder.map((r, i) => {
    const fps = r.fps || srcFps || 30;
    return `[s${i}]fps=${fps},scale=${r.width}:${r.height}:flags=bicubic,format=yuv420p[o${i}]`;
  });
  const graph = n === 1 ? chains[0].replace('[s0]', '[0:v:0]') : `[0:v:0]split=${n}${labels};${chains.join(';')}`;
  const args = ['-hide_banner', '-loglevel', 'info', '-stats', '-f', 'mpegts', '-i', 'pipe:0', '-filter_complex', graph];
  ladder.forEach((_, i) => args.push('-map', `[o${i}]`));
  if (hasAudio) args.push('-map', '0:a:0');
  ladder.forEach((r, i) => args.push(...videoArgs(encoder, i, r, r.fps || srcFps || 30, keyint)));
  if (hasAudio) args.push('-c:a', 'aac', '-b:a', `${audioBitrate}k`, '-ar', '48000', '-ac', '2');
  args.push('-max_muxing_queue_size', '2048', '-f', 'flv', '-flvflags', 'no_duration_filesize', out);
  return args;
}

// BPM 挿入後の FLV (stdin) を無変換で RTMP へ
function flvPushArgs(outUrl) {
  return ['-hide_banner', '-loglevel', 'warning', '-nostats', '-f', 'flv', '-i', 'pipe:0',
    '-map', '0:v', '-map', '0:a?', '-c', 'copy', '-f', 'flv', '-flvflags', 'no_duration_filesize', outUrl];
}

module.exports = { detectEncoders, pickEncoder, copyArgs, ladderArgs, flvPushArgs, ENCODERS };
