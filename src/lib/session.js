// 録画セッション: 映像(+音声)レンディションをまとめて録画し、1 本の MP4 にする

import { RenditionRecorder } from './hls.js';
import { finalize } from './fmp4.js';
import { MemoryStore } from './store.js';

export class RecordingSession {
  /**
   * @param {object} opt
   * @param {string} opt.mediaUrl 映像 (または映像+音声) のメディアプレイリスト
   * @param {string|null} opt.audioUrl 別音声のメディアプレイリスト
   * @param {boolean} [opt.liveFromStart]
   * @param {number} [opt.concurrency]
   * @param {(msg:string, level?:string)=>void} [opt.log]
   * @param {()=>void} [opt.onProgress]
   * @param {object} [opt.store] mdat の書き出し先 (省略時はメモリ)
   */
  constructor(opt) {
    this.opt = opt;
    this.store = opt.store ?? new MemoryStore();
    const separate = !!opt.audioUrl;
    const common = {
      keepOriginalTimestamps: separate,
      liveFromStart: opt.liveFromStart,
      concurrency: opt.concurrency,
      log: opt.log,
      onProgress: opt.onProgress,
      store: this.store,
    };
    this.renditions = [
      new RenditionRecorder({ ...common, url: opt.mediaUrl, label: separate ? '映像' : 'メイン' }),
    ];
    if (separate) {
      this.renditions.push(new RenditionRecorder({ ...common, url: opt.audioUrl, label: '音声' }));
    }
  }

  async run() {
    const results = await Promise.allSettled(this.renditions.map((r) => r.run()));
    const err = results.find((r) => r.status === 'rejected');
    // 片方が失敗したらもう片方も止める
    if (err) this.stop();
    return { error: err?.reason ?? null };
  }

  stop() {
    for (const r of this.renditions) r.stop();
  }

  get live() {
    return this.renditions.some((r) => r.live);
  }

  stats() {
    const rs = this.renditions;
    return {
      bytes: rs.reduce((n, r) => n + r.bytes, 0),
      duration: Math.min(...rs.map((r) => r.duration)),
      done: rs.reduce((n, r) => n + r.done, 0),
      total: rs.every((r) => r.total !== null) ? rs.reduce((n, r) => n + r.total, 0) : null,
      failed: rs.reduce((n, r) => n + r.failed, 0),
      live: this.live,
      finished: rs.every((r) => r.finished),
    };
  }

  /**
   * 現時点までの録画内容を MP4 の Blob パーツにする (録画中でも可)。
   * OPFS ストアの場合、mdat はディスク上のファイルの slice なのでメモリをほとんど使わない
   */
  async buildParts() {
    const inputs = this.renditions.map((r) => r.snapshot()).filter(Boolean);
    if (inputs.length < this.renditions.length) {
      if (!inputs.length) throw new Error('まだデータがありません');
      this.opt.log?.('一部のトラックにデータがないため、取得できたトラックだけで保存します', 'warn');
    }
    const resolve = await this.store.seal();
    return finalize(inputs, resolve);
  }

  /** 一時データを削除する */
  destroy() {
    return this.store.destroy();
  }
}
