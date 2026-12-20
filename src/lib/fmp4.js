// Fragmented MP4 の結合・タイムスタンプ再基準化
//
// 大きなファイルを扱うため 2 段階に分けている:
//   1. splitFragment(): 取り込み時にフラグメントを (moof, mdat 群) の組に分け、
//      moof (小さい) とその解析結果だけをメモリに残す。mdat は呼び出し側がディスクへ書き出す
//   2. finalize(): 保存時に moov を合成し、moof を書き換えて mdat と並べた Blob パーツ列を作る
//
// 複数入力 (映像と別音声など) の場合は track_ID を振り直して moov を合成し、
// フラグメントをデコード時刻順に並べる。全入力の最小時刻が 0 になるよう tfdt を詰める。

const td = new TextDecoder('ascii');

function u32(b, o) {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}
function setU32(b, o, v) {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}
function u64(b, o) {
  return u32(b, o) * 2 ** 32 + u32(b, o + 4);
}
function setU64(b, o, v) {
  setU32(b, o, Math.floor(v / 2 ** 32));
  setU32(b, o + 4, v % 2 ** 32);
}

/** [start, end) の範囲にある box を列挙する */
export function boxes(b, start = 0, end = b.length) {
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = u32(b, p);
    const type = td.decode(b.subarray(p + 4, p + 8));
    let header = 8;
    if (size === 1) {
      size = u64(b, p + 8);
      header = 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < header || p + size > end) break; // 壊れている/途中で切れている
    out.push({ type, start: p, end: p + size, body: p + header });
    p += size;
  }
  return out;
}

function child(b, box, type) {
  return boxes(b, box.body, box.end).find((x) => x.type === type);
}
function children(b, box, type) {
  return boxes(b, box.body, box.end).filter((x) => x.type === type);
}

function makeBox(type, parts) {
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  setU32(out, 0, size);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let o = 8;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** 初期化セグメントから ftyp / moov / トラック情報を取り出す */
export function parseInit(init) {
  const top = boxes(init);
  const ftyp = top.find((x) => x.type === 'ftyp');
  const moov = top.find((x) => x.type === 'moov');
  if (!moov) throw new Error('初期化セグメントに moov がありません');
  const mvhd = child(init, moov, 'mvhd');
  const tracks = children(init, moov, 'trak').map((trak) => {
    const tkhd = child(init, trak, 'tkhd');
    const idOff = tkhd.body + (init[tkhd.body] === 1 ? 20 : 12);
    const mdia = child(init, trak, 'mdia');
    const mdhd = child(init, mdia, 'mdhd');
    const tsOff = mdhd.body + (init[mdhd.body] === 1 ? 20 : 12);
    const hdlr = child(init, mdia, 'hdlr');
    return {
      box: trak,
      id: u32(init, idOff),
      idOffset: idOff - trak.start,
      timescale: u32(init, tsOff),
      handler: hdlr ? td.decode(init.subarray(hdlr.body + 8, hdlr.body + 12)) : '',
    };
  });
  const mvex = child(init, moov, 'mvex');
  const trex = mvex ? children(init, mvex, 'trex') : [];
  const movieTimescale = u32(init, mvhd.body + (init[mvhd.body] === 1 ? 20 : 12));
  return { ftyp, moov, mvhd, tracks, trex, movieTimescale };
}

/**
 * trak (コピー) 内の movie timescale 単位の値 (tkhd.duration, elst.segment_duration) を
 * 別の movie timescale に換算する
 */
function rescaleTrak(trak, from, to) {
  if (from === to || !from) return;
  const conv = (v) => Math.round((v * to) / from);
  const top = { body: 8, end: trak.length };
  const tkhd = child(trak, top, 'tkhd');
  if (tkhd) {
    const v1 = trak[tkhd.body] === 1;
    const off = tkhd.body + (v1 ? 28 : 20);
    if (v1) setU64(trak, off, conv(u64(trak, off)));
    else setU32(trak, off, conv(u32(trak, off)));
  }
  const edts = child(trak, top, 'edts');
  const elst = edts && child(trak, edts, 'elst');
  if (elst) {
    const v1 = trak[elst.body] === 1;
    const n = u32(trak, elst.body + 4);
    for (let i = 0, o = elst.body + 8; i < n; i++, o += v1 ? 20 : 12) {
      if (v1) setU64(trak, o, conv(u64(trak, o)));
      else setU32(trak, o, conv(u32(trak, o)));
    }
  }
}

/**
 * フラグメント (moof + mdat の並び。styp/sidx 等が混ざっていてもよい) を組に分ける
 * @returns {{moof: Uint8Array, moofStart: number, trafs: object[], mdats: Uint8Array[]}[]}
 *   moof はコピー (元バッファを解放できるように)、mdats は元バッファの subarray
 */
export function splitFragment(frag) {
  const pairs = [];
  let cur = null;
  for (const bx of boxes(frag)) {
    if (bx.type === 'moof') {
      const moof = frag.slice(bx.start, bx.end);
      cur = { moof, moofStart: bx.start, trafs: parseMoof(moof), mdats: [] };
      pairs.push(cur);
    } else if (bx.type === 'mdat' && cur) {
      cur.mdats.push(frag.subarray(bx.start, bx.end));
    }
    // styp, sidx, prft, emsg などは捨てる
  }
  return pairs.filter((p) => p.mdats.length > 0);
}

/** moof 内の書き換え対象 (track_ID / base-data-offset / tfdt) の位置と値 */
function parseMoof(moof) {
  const top = { body: 8, end: moof.length };
  const mfhd = child(moof, top, 'mfhd');
  const trafs = [];
  for (const traf of children(moof, top, 'traf')) {
    const tfhd = child(moof, traf, 'tfhd');
    if (!tfhd) continue;
    const tfdt = child(moof, traf, 'tfdt');
    const v1 = tfdt ? moof[tfdt.body] === 1 : false;
    trafs.push({
      idOff: tfhd.body + 4,
      trackId: u32(moof, tfhd.body + 4),
      flags: u32(moof, tfhd.body) & 0xffffff,
      baseOff: tfhd.body + 8,
      tfdtOff: tfdt ? tfdt.body + 4 : null,
      v1,
      time: tfdt ? (v1 ? u64(moof, tfdt.body + 4) : u32(moof, tfdt.body + 4)) : null,
    });
  }
  trafs.seqOff = mfhd ? mfhd.body + 4 : null;
  return trafs;
}

/**
 * @param {{init: Uint8Array, pairs: {moof, moofStart, trafs, mdats}[]}[]} inputs
 *   mdats の要素は resolve() に渡す値 (Uint8Array やストアの位置情報)
 * @param {(loc:any)=>(Uint8Array|Blob)} resolve mdat の位置から Blob パーツを得る
 * @param {(loc:any)=>number} [sizeOf] mdat のバイト数
 * @returns {(Uint8Array|Blob)[]} Blob パーツ
 */
export function finalize(inputs, resolve = (x) => x, sizeOf = (x) => x.byteLength ?? x.size ?? x.len) {
  // --- 1. 初期化セグメントの解析と track_ID の振り直し
  let nextId = 1;
  const parsed = inputs.map((inp) => {
    const info = parseInit(inp.init);
    const idMap = new Map();
    const timescale = new Map();
    for (const t of info.tracks) {
      const nid = inputs.length === 1 ? t.id : nextId++;
      idMap.set(t.id, nid);
      timescale.set(nid, t.timescale);
    }
    if (inputs.length === 1) nextId = Math.max(...info.tracks.map((t) => t.id)) + 1;
    return { ...inp, info, idMap, timescale };
  });

  // --- 2. moov の合成
  const first = parsed[0];
  const mvhd = first.init.slice(first.info.mvhd.start, first.info.mvhd.end);
  setU32(mvhd, mvhd.length - 4, nextId); // next_track_ID
  const traks = [];
  const trexes = [];
  for (const p of parsed) {
    for (const t of p.info.tracks) {
      const trak = p.init.slice(t.box.start, t.box.end);
      setU32(trak, t.idOffset, p.idMap.get(t.id));
      rescaleTrak(trak, p.info.movieTimescale, first.info.movieTimescale);
      traks.push(trak);
    }
    for (const tx of p.info.trex) {
      const trex = p.init.slice(tx.start, tx.end);
      const old = u32(trex, 12);
      setU32(trex, 12, p.idMap.get(old) ?? old);
      trexes.push(trex);
    }
  }
  const moov = makeBox('moov', [mvhd, ...traks, makeBox('mvex', trexes)]);
  const ftyp = first.info.ftyp
    ? first.init.subarray(first.info.ftyp.start, first.info.ftyp.end)
    : null;

  // --- 3. 各組のデコード時刻 (秒)
  const all = [];
  for (const [inputIndex, p] of parsed.entries()) {
    for (const pair of p.pairs) {
      const t0 = pair.trafs.find((t) => t.time !== null);
      const nid = t0 && (p.idMap.get(t0.trackId) ?? t0.trackId);
      const sec = t0 ? t0.time / (p.timescale.get(nid) || 90000) : null;
      all.push({ pair, p, inputIndex, sec });
    }
  }

  // --- 4. 全体の最小時刻を 0 にする
  let minSec = Infinity;
  for (const x of all) if (x.sec !== null && x.sec < minSec) minSec = x.sec;
  if (minSec === Infinity) minSec = 0;

  // 複数入力のときはデコード時刻順に並べる (同時刻なら入力順)
  if (inputs.length > 1) {
    all.sort((a, b) => (a.sec ?? 0) - (b.sec ?? 0) || a.inputIndex - b.inputIndex);
  }

  // --- 5. 出力
  const parts = [];
  let pos = 0;
  if (ftyp) {
    parts.push(ftyp);
    pos += ftyp.length;
  }
  parts.push(moov);
  pos += moov.length;

  let seq = 1;
  for (const { pair, p } of all) {
    // moof は保存のたびに書き換えるのでコピーしてから
    const moof = pair.moof.slice();
    if (pair.trafs.seqOff !== null) setU32(moof, pair.trafs.seqOff, seq++);
    for (const t of pair.trafs) {
      const newId = p.idMap.get(t.trackId) ?? t.trackId;
      setU32(moof, t.idOff, newId);
      if (t.flags & 0x1) {
        // base-data-offset が絶対位置で入っている場合は新しい位置に合わせる
        setU64(moof, t.baseOff, u64(pair.moof, t.baseOff) - pair.moofStart + pos);
      }
      if (t.tfdtOff !== null) {
        const ts = p.timescale.get(newId) || 90000;
        const v = Math.max(0, t.time - Math.round(minSec * ts));
        if (t.v1) setU64(moof, t.tfdtOff, v);
        else setU32(moof, t.tfdtOff, v >>> 0);
      }
    }
    parts.push(moof);
    pos += moof.length;
    for (const m of pair.mdats) {
      parts.push(resolve(m));
      pos += sizeOf(m);
    }
  }
  return parts;
}
