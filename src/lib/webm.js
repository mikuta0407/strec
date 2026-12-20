// MediaRecorder が出力する WebM に Duration を書き込む
//
// MediaRecorder の WebM は Segment のサイズが「不明」で、Info に Duration がない
// (Firefox は Duration = 0 を書く)。
// そのままだと多くのプレイヤーで長さが表示されず、シークもしにくい。
// 先頭チャンク (数 KB〜数 MB) だけを書き換え、Info に Duration を追加する。
// SeekHead がある場合は、Info より後ろを指す SeekPosition を挿入したバイト数だけずらす。
// Segment サイズが確定している場合は何もしない。

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_SEEKHEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEKPOSITION = 0x53ac;
const ID_INFO = 0x1549a966;
const ID_TIMECODESCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;

function readId(b, p) {
  const first = b[p];
  let len = 1;
  if (first & 0x80) len = 1;
  else if (first & 0x40) len = 2;
  else if (first & 0x20) len = 3;
  else if (first & 0x10) len = 4;
  else return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + b[p + i];
  return { id, len };
}

function readSize(b, p) {
  const first = b[p];
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8) return null;
  let v = first & (0xff >> len);
  let allOnes = v === 0xff >> len;
  for (let i = 1; i < len; i++) {
    v = v * 256 + b[p + i];
    if (b[p + i] !== 0xff) allOnes = false;
  }
  return { size: allOnes ? -1 : v, len };
}

function readUint(b, p, n) {
  let v = 0;
  for (let i = 0; i < n; i++) v = v * 256 + b[p + i];
  return v;
}

function children(b, start, end) {
  const out = [];
  let p = start;
  while (p < end) {
    const id = readId(b, p);
    const sz = id && readSize(b, p + id.len);
    if (!id || !sz || sz.size < 0) break;
    const body = p + id.len + sz.len;
    out.push({ id: id.id, body, end: body + sz.size });
    p = body + sz.size;
  }
  return out;
}

/** 8 バイト固定長の EBML サイズ */
function size8(n) {
  const out = new Uint8Array(8);
  out[0] = 0x01;
  let v = n;
  for (let i = 7; i >= 1; i--) {
    out[i] = v % 256;
    v = Math.floor(v / 256);
  }
  return out;
}

/**
 * @param {Uint8Array} head WebM の先頭 (EBML ヘッダと Info を含む)
 * @param {number} durationMs 録画時間 (ミリ秒)
 * @returns {Uint8Array|null} 書き換えた先頭。対応できない形式なら null
 */
export function patchWebmDuration(head, durationMs) {
  let p = 0;
  const ebml = readId(head, p);
  if (!ebml || ebml.id !== ID_EBML) return null;
  const ebmlSize = readSize(head, p + ebml.len);
  if (!ebmlSize || ebmlSize.size < 0) return null;
  p += ebml.len + ebmlSize.len + ebmlSize.size;

  const seg = readId(head, p);
  if (!seg || seg.id !== ID_SEGMENT) return null;
  const segSize = readSize(head, p + seg.len);
  if (!segSize || segSize.size !== -1) return null; // サイズ確定済みなら書き換えない
  p += seg.len + segSize.len;
  const segData = p; // SeekPosition の基準
  const seekPositions = []; // { off, len, value }

  // Segment 直下の要素を Info まで進める
  while (p < head.length) {
    const el = readId(head, p);
    if (!el) return null;
    const sz = readSize(head, p + el.len);
    if (!sz || sz.size < 0) return null;
    const bodyStart = p + el.len + sz.len;
    const end = bodyStart + sz.size;
    if (el.id === ID_SEEKHEAD) {
      if (end > head.length) return null;
      for (const seek of children(head, bodyStart, end)) {
        if (seek.id !== ID_SEEK) continue;
        for (const c of children(head, seek.body, seek.end)) {
          if (c.id === ID_SEEKPOSITION) {
            seekPositions.push({ off: c.body, len: c.end - c.body, value: readUint(head, c.body, c.end - c.body) });
          }
        }
      }
    }
    if (el.id === ID_INFO) {
      if (end > head.length) return null;
      let scale = 1000000;
      let durationAt = null; // 既存の Duration { off, size }
      let q = bodyStart;
      while (q < end) {
        const c = readId(head, q);
        const cs = c && readSize(head, q + c.len);
        if (!c || !cs || cs.size < 0) return null;
        const cb = q + c.len + cs.len;
        if (c.id === ID_DURATION) durationAt = { off: cb, size: cs.size };
        if (c.id === ID_TIMECODESCALE) scale = readUint(head, cb, cs.size);
        q = cb + cs.size;
      }
      const value = (durationMs * 1e6) / scale;
      if (durationAt) {
        // 既にある場合: 0 (Firefox の MediaRecorder) ならその場で上書き。正の値ならそのまま
        const dv = new DataView(head.buffer, head.byteOffset + durationAt.off, durationAt.size);
        const cur = durationAt.size === 8 ? dv.getFloat64(0) : durationAt.size === 4 ? dv.getFloat32(0) : NaN;
        if (!(cur === 0)) return null;
        const out = head.slice();
        const ov = new DataView(out.buffer, durationAt.off, durationAt.size);
        if (durationAt.size === 8) ov.setFloat64(0, value);
        else ov.setFloat32(0, value);
        return out;
      }
      // Duration (float64, TimecodeScale 単位) を追加
      const dur = new Uint8Array(2 + 1 + 8);
      dur[0] = 0x44;
      dur[1] = 0x89;
      dur[2] = 0x88; // size = 8
      new DataView(dur.buffer).setFloat64(3, value);

      const body = head.subarray(bodyStart, end);
      const idBytes = head.subarray(p, p + el.len);
      const newSize = size8(body.length + dur.length);
      const out = new Uint8Array(head.length - (end - p) + idBytes.length + 8 + body.length + dur.length);
      let o = 0;
      out.set(head.subarray(0, p), o);
      o += p;
      out.set(idBytes, o);
      o += idBytes.length;
      out.set(newSize, o);
      o += 8;
      out.set(body, o);
      o += body.length;
      out.set(dur, o);
      o += dur.length;
      out.set(head.subarray(end), o);

      // Info より後ろを指す SeekPosition をずらす (SeekHead は Info より前にあるので位置は変わらない)
      const delta = out.length - head.length;
      const infoRel = p - segData;
      for (const sp of seekPositions) {
        if (sp.value <= infoRel) continue;
        const v = sp.value + delta;
        if (v >= 2 ** (8 * sp.len)) return null; // 元のフィールド長に収まらない
        for (let i = sp.len - 1, x = v; i >= 0; i--, x = Math.floor(x / 256)) out[sp.off + i] = x % 256;
      }
      return out;
    }
    p = end;
  }
  return null;
}
