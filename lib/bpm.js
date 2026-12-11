'use strict';
// FLV ストリームを通過させながら、各映像トラックの IDR 直前に
// BPM (Broadcast Performance Metrics) の SEI (user_data_unregistered) を 3 つ挿入する。
//   BPM TS  : タイムスタンプ
//   BPM SM  : セッションメトリクス (rendered / lagged / dropped / output)
//   BPM ERM : エンコード済みレンディションメトリクス (input / skipped / output)
// 仕様: Amazon IVS Multitrack Video Broadcast Software Integration Guide
const { Transform } = require('stream');

const UUID_TS = Buffer.from('0aecffe752724e2fa62fd19cd61a93b5', 'hex');
const UUID_SM = Buffer.from('ca60e71c6a8b4388a377151df7bf8ac2', 'hex');
const UUID_ERM = Buffer.from('f1fbc1d5101e4fb5a61eb8ce3c07b8c0', 'hex');

const TS_TYPE_RFC3339 = 1;
const EV_CTS = 1, EV_FER = 2, EV_FERC = 3, EV_PIR = 4;

function tsField(event, iso) {
  return Buffer.concat([Buffer.from([TS_TYPE_RFC3339, event]), Buffer.from(iso + '\0', 'utf8')]);
}

function counters(values) {
  const b = Buffer.alloc(1 + values.length * 5);
  b[0] = (values.length - 1) & 0x0f;
  values.forEach((v, i) => {
    b[1 + i * 5] = i + 1; // counter_tag は 1 始まりの連番
    b.writeUInt32BE(v >>> 0, 2 + i * 5);
  });
  return b;
}

function payloadTS(iso) {
  const events = [EV_CTS, EV_FER, EV_FERC, EV_PIR];
  return Buffer.concat([UUID_TS, Buffer.from([(events.length - 1) & 0x0f]), ...events.map((e) => tsField(e, iso))]);
}
function payloadSM(iso, frames) {
  // rendered, lagged, dropped, output
  return Buffer.concat([UUID_SM, Buffer.from([0]), tsField(EV_PIR, iso), counters([frames, 0, 0, frames])]);
}
function payloadERM(iso, frames) {
  // input, skipped, output
  return Buffer.concat([UUID_ERM, Buffer.from([0]), tsField(EV_PIR, iso), counters([frames, 0, frames])]);
}

// SEI RBSP を作り、エミュレーション防止バイトを入れ、4 バイト長プレフィックス付き NAL にする
function seiNal(codec, payload) {
  const head = [5]; // payloadType 5 = user_data_unregistered
  let size = payload.length;
  while (size >= 255) { head.push(255); size -= 255; }
  head.push(size);
  const rbsp = Buffer.concat([Buffer.from(head), payload, Buffer.from([0x80])]);
  const out = [];
  let zeros = 0;
  for (const byte of rbsp) {
    if (zeros >= 2 && byte <= 3) { out.push(3); zeros = 0; }
    out.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  const nalHeader = codec === 'hevc' ? [0x4e, 0x01] : [0x06]; // HEVC: PREFIX_SEI(39) / AVC: SEI(6)
  const nal = Buffer.concat([Buffer.from(nalHeader), Buffer.from(out)]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(nal.length);
  return Buffer.concat([len, nal]);
}

// 映像タグのボディを解析: { codec, track, key, nalOffset } または null (対象外)
function parseVideoTag(d) {
  if (d.length < 6) return null;
  const b0 = d[0];
  const key = ((b0 >> 4) & 7) === 1;
  if (!(b0 & 0x80)) {
    // 従来形式: AVC (codecId 7), AVCPacketType 1 = NALU
    if ((b0 & 0x0f) !== 7 || d[1] !== 1) return null;
    return { codec: 'h264', track: 0, key, nalOffset: 5 };
  }
  let pktType = b0 & 0x0f;
  let off = 1;
  let track = 0;
  if (pktType === 6) {
    // Multitrack
    const mtType = d[1] >> 4;
    pktType = d[1] & 0x0f;
    if (mtType !== 0) return null; // OneTrack のみ対応
    off = 2;
  }
  const fourcc = d.toString('latin1', off, off + 4);
  off += 4;
  if ((b0 & 0x0f) === 6) track = d[off++];
  const codec = fourcc === 'avc1' ? 'h264' : fourcc === 'hvc1' ? 'hevc' : null;
  if (!codec) return null;
  if (pktType === 1) off += 3; // CodedFrames: composition time
  else if (pktType !== 3) return null; // CodedFramesX 以外 (SequenceStart 等) は対象外
  return { codec, track, key, nalOffset: off };
}

// 最初の VCL NAL の位置 (長さプレフィックスの先頭) を返す。壊れていたら -1
function findFirstVcl(d, start, codec) {
  let p = start;
  while (p + 4 < d.length) {
    const len = d.readUInt32BE(p);
    if (len < 1 || p + 4 + len > d.length) return -1;
    const h = d[p + 4];
    const vcl = codec === 'hevc' ? ((h >> 1) & 0x3f) < 32 : (h & 0x1f) >= 1 && (h & 0x1f) <= 5;
    if (vcl) return p;
    p += 4 + len;
  }
  return -1;
}

class BpmInjector extends Transform {
  constructor() {
    super();
    this.buf = Buffer.alloc(0);
    this.headerDone = false;
    this.frames = new Map(); // track -> 前回 IDR 以降のフレーム数
    this.injected = 0;
  }

  _transform(chunk, _enc, cb) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out = [];
    let p = 0;
    if (!this.headerDone) {
      if (this.buf.length < 13) return cb();
      const hdr = this.buf.readUInt32BE(5) + 4; // ヘッダ + PreviousTagSize0
      if (this.buf.length < hdr) return cb();
      out.push(this.buf.subarray(0, hdr));
      p = hdr;
      this.headerDone = true;
    }
    while (this.buf.length - p >= 11) {
      const size = this.buf.readUIntBE(p + 1, 3);
      const total = 11 + size + 4;
      if (this.buf.length - p < total) break;
      const tag = this.buf.subarray(p, p + total);
      out.push(tag[0] === 9 ? this._video(tag, size) : tag);
      p += total;
    }
    this.buf = this.buf.subarray(p);
    cb(null, Buffer.concat(out));
  }

  _video(tag, size) {
    const data = tag.subarray(11, 11 + size);
    const info = parseVideoTag(data);
    if (!info) return tag;
    const count = this.frames.get(info.track);
    if (!info.key) {
      this.frames.set(info.track, (count || 0) + 1);
      return tag;
    }
    this.frames.set(info.track, 1);
    const at = findFirstVcl(data, info.nalOffset, info.codec);
    if (at < 0) return tag;
    const iso = new Date().toISOString();
    const n = count || 0; // 最初の IDR は 0
    const sei = Buffer.concat([
      seiNal(info.codec, payloadTS(iso)),
      seiNal(info.codec, payloadSM(iso, n)),
      seiNal(info.codec, payloadERM(iso, n)),
    ]);
    const newSize = size + sei.length;
    const head = Buffer.from(tag.subarray(0, 11));
    head.writeUIntBE(newSize, 1, 3);
    const prev = Buffer.alloc(4);
    prev.writeUInt32BE(11 + newSize);
    this.injected++;
    return Buffer.concat([head, data.subarray(0, at), sei, data.subarray(at), prev]);
  }

  _flush(cb) {
    cb(null, this.buf);
  }
}

module.exports = { BpmInjector, parseVideoTag, seiNal, UUID_TS, UUID_SM, UUID_ERM };
