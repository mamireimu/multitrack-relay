'use strict';
// BPM 挿入のテスト: ffmpeg で 3 トラックの FLV を作り、挿入器に通して、
//  - 各トラックの各キーフレームに BPM SEI が 3 つ入っていること
//  - 出力がまだ正しい FLV として ffprobe で 3 映像 + 1 音声に読めること
// を確認する。 使い方: node test/bpm.test.js
const { spawnSync } = require('child_process');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { BpmInjector, parseVideoTag, UUID_TS, UUID_SM, UUID_ERM } = require('../lib/bpm');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtr-test-'));
const src = path.join(dir, 'in.flv');
const dst = path.join(dir, 'out.flv');

const gen = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30', '-f', 'lavfi', '-i', 'sine', '-t', '4',
  '-filter_complex', '[0:v]split=3[a][b][c];[b]scale=426:240[b2];[c]scale=320:180[c2]',
  '-map', '[a]', '-map', '[b2]', '-map', '[c2]', '-map', '1:a',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-c:a', 'aac', '-f', 'flv', src]);
assert.strictEqual(gen.status, 0, 'ffmpeg でテスト素材を作れません: ' + gen.stderr);

function tags(buf) {
  const out = [];
  let p = buf.readUInt32BE(5) + 4;
  while (p + 11 <= buf.length) {
    const size = buf.readUIntBE(p + 1, 3);
    out.push({ type: buf[p], data: buf.subarray(p + 11, p + 11 + size), prev: buf.readUInt32BE(p + 11 + size) });
    p += 11 + size + 4;
  }
  return out;
}

(async () => {
  const input = fs.readFileSync(src);
  const inj = new BpmInjector();
  const chunks = [];
  inj.on('data', (c) => chunks.push(c));
  // わざと中途半端な大きさで刻んで流し、境界またぎを確かめる
  for (let i = 0; i < input.length; i += 777) inj.write(input.subarray(i, i + 777));
  inj.end();
  await new Promise((r) => inj.on('end', r));
  const output = Buffer.concat(chunks);
  fs.writeFileSync(dst, output);

  const keyByTrack = new Map();
  for (const t of tags(output)) {
    assert.strictEqual(t.prev, 11 + t.data.length, 'PreviousTagSize が合っていません');
    if (t.type !== 9) continue;
    const info = parseVideoTag(t.data);
    if (!info || !info.key) continue;
    keyByTrack.set(info.track, (keyByTrack.get(info.track) || 0) + 1);
    for (const uuid of [UUID_TS, UUID_SM, UUID_ERM]) {
      assert.ok(t.data.includes(uuid), `トラック ${info.track} のキーフレームに BPM SEI がありません`);
    }
  }
  assert.deepStrictEqual([...keyByTrack.keys()].sort(), [0, 1, 2], '3 トラックすべてにキーフレームがあるはず');
  for (const [track, n] of keyByTrack) assert.ok(n >= 4, `トラック ${track} のキーフレームが少なすぎます (${n})`);

  const probe = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height', '-of', 'csv=p=0', dst]);
  const streams = probe.stdout.toString().trim().split(/\r?\n/);
  assert.deepStrictEqual(streams, ['video,640,360', 'video,426,240', 'video,320,180', 'audio'], 'ffprobe の結果が想定と違います: ' + streams);

  // デコードしてもエラーが出ないこと (SEI の構文が壊れていない)
  const dec = spawnSync('ffmpeg', ['-v', 'error', '-i', dst, '-map', '0:v', '-f', 'null', '-']);
  assert.strictEqual(dec.stderr.toString().trim(), '', 'デコード時にエラー: ' + dec.stderr);

  console.log(`OK: ${inj.injected} 個のキーフレームに BPM を挿入 (トラックごと: ${[...keyByTrack].map(([t, n]) => `#${t}=${n}`).join(' ')})`);
  fs.rmSync(dir, { recursive: true, force: true });
})().catch((e) => { console.error('NG:', e.message); process.exit(1); });
