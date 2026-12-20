// HLS レンディション 1 本分の録画処理
// プレイリスト取得 → セグメント取得 → (AES-128 復号) → (TS なら mux.js で fMP4 化) → 蓄積

import { parsePlaylist, ivFor } from './m3u8.js';
import { parseInit, splitFragment } from './fmp4.js';
import { MemoryStore } from './store.js';

/* global muxjs */

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });

export async function fetchWithRetry(url, { range, signal, as = 'bytes', retries = 4 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    try {
      const headers = {};
      if (range) headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
      const res = await fetch(url, { headers, signal, credentials: 'include', cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
      if (as === 'text') return await res.text();
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      lastErr = e;
      // 404/403 は数回で諦める
      await sleep(500 * 2 ** i, signal);
    }
  }
  throw lastErr;
}

/** TS の同期バイトを探す (偽の画像ヘッダが先頭に付いているサイト対策) */
function findTsStart(b) {
  if (b[0] === 0x47) return 0;
  const limit = Math.min(b.length - 376, 64 * 1024);
  for (let o = 0; o < limit; o++) {
    if (b[o] === 0x47 && b[o + 188] === 0x47 && b[o + 376] === 0x47) return o;
  }
  return -1;
}

function looksLikeMp4(b) {
  const t = String.fromCharCode(b[4], b[5], b[6], b[7]);
  return ['ftyp', 'styp', 'moof', 'sidx', 'moov'].includes(t);
}

/** ストアへの書き込み失敗 (容量不足など)。録画を続けられないので致命的エラーとして扱う */
export class StoreError extends Error {
  constructor(cause) {
    super(`一時ファイルへの書き込みに失敗しました: ${cause?.message ?? cause}`);
    this.name = 'StoreError';
    this.cause = cause;
  }
}

export class RenditionRecorder {
  /**
   * @param {object} opt
   * @param {string} opt.url メディアプレイリスト URL
   * @param {string} opt.label 表示名 ('映像' / '音声' など)
   * @param {boolean} opt.keepOriginalTimestamps 別音声と同期させる場合 true
   * @param {boolean} opt.liveFromStart ライブ時、プレイリストに残っている過去分も取得するか
   * @param {number} opt.concurrency 同時ダウンロード数
   * @param {(msg:string, level?:string)=>void} opt.log
   * @param {()=>void} opt.onProgress
   * @param {{append:(u8:Uint8Array)=>Promise<any>}} [opt.store] mdat の書き出し先
   */
  constructor(opt) {
    const given = Object.fromEntries(Object.entries(opt).filter(([, v]) => v !== undefined));
    this.opt = { concurrency: 4, liveFromStart: false, ...given };
    this.abort = new AbortController();
    this.store = this.opt.store ?? new MemoryStore();
    this.init = null;
    this.pairs = []; // { moof, moofStart, trafs, mdats: loc[] }  (mdat 本体はストア側)
    this.bytes = 0;
    this.duration = 0; // 処理済みセグメントの合計秒数
    this.done = 0;
    this.total = null; // VOD のときのみ
    this.failed = 0;
    this.live = false;
    this.finished = false;
    this.lastSeq = -1;
    this.keys = new Map();
    this.transmuxer = null;
    this.mapCache = new Map();
  }

  log(msg, level) {
    this.opt.log?.(`[${this.opt.label}] ${msg}`, level);
  }

  stop() {
    this.abort.abort();
  }

  snapshot() {
    return this.init && this.pairs.length ? { init: this.init, pairs: this.pairs.slice() } : null;
  }

  async run() {
    const { signal } = this.abort;
    try {
      let first = true;
      while (!signal.aborted) {
        const text = await fetchWithRetry(this.opt.url, { as: 'text', signal });
        const pl = parsePlaylist(text, this.opt.url);
        if (pl.type !== 'media') throw new Error('メディアプレイリストではありません');
        this.live = !pl.endList;

        let segs = pl.segments.filter((s) => s.sequence > this.lastSeq);
        if (first) {
          if (this.live && !this.opt.liveFromStart) segs = segs.slice(-3);
          if (!this.live) this.total = segs.length;
          this.log(
            this.live
              ? `ライブ配信を録画します (target ${pl.targetDuration}s)`
              : `VOD: ${segs.length} セグメント / 約 ${Math.round(pl.segments.reduce((n, s) => n + s.duration, 0))} 秒`,
          );
        } else if (segs.length && this.lastSeq >= 0 && segs[0].sequence > this.lastSeq + 1) {
          this.log(`セグメント ${this.lastSeq + 1}〜${segs[0].sequence - 1} を取りこぼしました`, 'warn');
        }
        first = false;

        await this.downloadAll(segs);

        if (!this.live) break;
        // ライブ: targetDuration の半分ごとに再取得
        await sleep(Math.max(1000, (pl.targetDuration * 1000) / 2), signal);
      }
    } catch (e) {
      if (e.name !== 'AbortError') {
        this.log(e.message, 'error');
        throw e;
      }
    } finally {
      this.finished = true;
      this.opt.onProgress?.();
    }
  }

  /** 並列にダウンロードしつつ、順番通りに処理する */
  async downloadAll(segs) {
    const { signal } = this.abort;
    const results = new Array(segs.length);
    let next = 0;
    let processed = 0;
    let wake = null;
    let waiting = []; // 先読み上限で待っているワーカー
    const wakeWorkers = () => {
      const w = waiting;
      waiting = [];
      w.forEach((r) => r());
    };
    // 先読みの上限。処理 (書き込み) が詰まったときにメモリが膨らまないようにする
    const window = this.opt.concurrency * 2;

    const worker = async () => {
      while (next < segs.length && !signal.aborted) {
        if (next >= processed + window) {
          await new Promise((r) => waiting.push(r));
          continue;
        }
        const i = next++;
        try {
          results[i] = { data: await this.fetchSegment(segs[i]) };
        } catch (e) {
          if (e.name === 'AbortError') return;
          results[i] = { error: e };
        }
        wake?.();
      }
    };
    const workers = Array.from({ length: this.opt.concurrency }, worker);
    // 停止時は待っている処理をすべて起こす
    const onAbort = () => {
      wake?.();
      wakeWorkers();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    while (processed < segs.length && !signal.aborted) {
      if (!results[processed]) {
        await new Promise((r) => (wake = r));
        continue;
      }
      const seg = segs[processed];
      const r = results[processed];
      results[processed] = null; // メモリ解放
      if (r.error) {
        this.failed++;
        this.log(`セグメント #${seg.sequence} の取得に失敗: ${r.error.message}`, 'warn');
      } else {
        try {
          await this.process(seg, r.data);
        } catch (e) {
          if (e instanceof StoreError) {
            this.abort.abort(); // onAbort でワーカーも起きる
            await Promise.allSettled(workers);
            throw e;
          }
          this.failed++;
          this.log(`セグメント #${seg.sequence} の処理に失敗: ${e.message}`, 'warn');
        }
      }
      this.lastSeq = seg.sequence;
      this.done++;
      this.duration += seg.duration;
      this.opt.onProgress?.();
      processed++;
      wakeWorkers();
    }
    signal.removeEventListener('abort', onAbort);
    wake = null;
    wakeWorkers();
    await Promise.allSettled(workers);
  }

  async fetchSegment(seg) {
    const { signal } = this.abort;
    let data = await fetchWithRetry(seg.url, { range: seg.range, signal });
    if (seg.key) data = await this.decrypt(seg, data);
    if (seg.map && !this.mapCache.has(seg.map.url)) {
      let init = await fetchWithRetry(seg.map.url, { range: seg.map.range, signal });
      if (seg.key) init = await this.decrypt(seg, init); // 暗号化された init は稀だが一応
      this.mapCache.set(seg.map.url, init);
    }
    return data;
  }

  async decrypt(seg, data) {
    const k = seg.key;
    if (k.method !== 'AES-128') {
      throw new Error(`暗号化方式 ${k.method} (${k.keyFormat}) には対応していません`);
    }
    let key = this.keys.get(k.url);
    if (!key) {
      const raw = await fetchWithRetry(k.url, { signal: this.abort.signal });
      if (raw.length !== 16) throw new Error(`鍵の長さが不正です (${raw.length} bytes)`);
      key = await crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt']);
      this.keys.set(k.url, key);
    }
    const out = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(seg) }, key, data);
    return new Uint8Array(out);
  }

  async process(seg, data) {
    // fMP4 (EXT-X-MAP あり): そのまま蓄積
    if (seg.map) {
      if (!this.init) this.init = this.mapCache.get(seg.map.url);
      await this.pushFragment(data);
      return;
    }
    if (looksLikeMp4(data)) {
      // EXT-X-MAP なしの fMP4: moov を含む最初のセグメントを init として使う
      // (moof/mdat 部分は pushFragment 側で取り出される)
      if (!this.init) this.init = data.slice();
      await this.pushFragment(data);
      return;
    }
    // TS (または ADTS/ID3 の音声) → mux.js で fMP4 へ
    const tsStart = findTsStart(data);
    if (tsStart > 0) data = data.subarray(tsStart);

    if (!this.transmuxer || seg.discontinuity) this.resetTransmuxer(seg.discontinuity);
    this.muxed = [];
    this.transmuxer.push(data);
    this.transmuxer.flush(); // data イベントは同期的に発火する
    for (const frag of this.muxed) await this.pushFragment(frag);
    this.muxed = [];
  }

  resetTransmuxer(discontinuity) {
    const keep = !!this.opt.keepOriginalTimestamps;
    if (discontinuity && keep) {
      this.log('ストリームに不連続点があります。音ズレする可能性があります', 'warn');
    }
    if (this.transmuxer && keep) return; // 元のタイムスタンプを使う場合は継続
    const t = new muxjs.mp4.Transmuxer({ remux: true, keepOriginalTimestamps: keep });
    if (!keep && this.duration > 0) {
      // 不連続点の後ろを、それまでの末尾に続けて配置する
      t.setBaseMediaDecodeTime(Math.round(this.duration * 90000));
    }
    t.on('data', (s) => {
      const init = new Uint8Array(s.initSegment);
      if (!this.init || parseInit(init).tracks.length > parseInit(this.init).tracks.length) {
        this.init = init;
      }
      this.muxed.push(new Uint8Array(s.data));
    });
    this.transmuxer = t;
  }

  /** moof はメモリに、mdat はストアに置く */
  async pushFragment(u8) {
    for (const pair of splitFragment(u8)) {
      const locs = [];
      for (const mdat of pair.mdats) {
        try {
          locs.push(await this.store.append(mdat));
        } catch (e) {
          throw new StoreError(e);
        }
        this.bytes += mdat.length;
      }
      pair.mdats = locs;
      this.pairs.push(pair);
    }
  }
}

/** マスタープレイリストを取得・解析する。メディアプレイリストならそのまま返す */
export async function loadPlaylist(url) {
  const text = await fetchWithRetry(url, { as: 'text', retries: 2 });
  return parsePlaylist(text, url);
}
