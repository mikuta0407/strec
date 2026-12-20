// 録画データの置き場所
//
// append(data) で書き込むと「位置 (loc)」が返る。seal() で書き込みを確定すると、
// loc を Blob パーツに変換する関数が返る。assemble(parts) でパーツ列を 1 つのファイルにまとめる。
//
// - MemoryStore: メモリ上に保持 (テスト・OPFS が使えない環境用)
// - OpfsStore  : Origin Private File System に書き出す。
//
// 注意: Firefox はパーツ数の多い Blob (数百個〜) をダウンロードするとき、内容を丸ごとメモリに
// 展開する (1000 パーツ・1 GB で +1 GB を確認)。単一の File なら展開されない。
// そのため保存時は assemble() で 1 ファイルに書き出してからダウンロードする。

export class MemoryStore {
  bytes = 0;
  async append(data) {
    this.bytes += data.byteLength ?? data.size;
    return data;
  }
  async seal() {
    return (loc) => loc;
  }
  async assemble(parts) {
    return { file: new Blob(parts), remove: async () => {} };
  }
  async dropChunks() {}
  async destroy() {}
}

const sizeOf = (p) => p.byteLength ?? p.size;

const ROOT_DIR = 'strec';
const LOCK_PREFIX = 'strec-store:';
// 1 ファイルの上限。FileSystemWritableFileStream は close するまで内容が確定しないため、
// 適度に区切って閉じる (途中保存のときも区切る)
const CHUNK_SIZE = 512 * 1024 * 1024;

async function rootDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(ROOT_DIR, { create: true });
}

export function opfsAvailable() {
  return typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory && !!navigator.locks;
}

export class OpfsStore {
  /** @param {string} name セッションごとに一意な名前 */
  static async open(name) {
    // 使用中であることを示すロック。タブが閉じられると自動で解放される。
    // 掃除処理に消されないよう、ディレクトリを作る前に取得する
    let releaseLock;
    await new Promise((resolve) => {
      navigator.locks.request(LOCK_PREFIX + name, () => {
        resolve();
        return new Promise((release) => (releaseLock = release));
      });
    });
    try {
      const parent = await rootDir();
      const dir = await parent.getDirectoryHandle(name, { create: true });
      const store = new OpfsStore(parent, dir, name);
      store.releaseLock = releaseLock;
      return store;
    } catch (e) {
      releaseLock();
      throw e;
    }
  }

  constructor(parent, dir, name) {
    this.parent = parent;
    this.dir = dir;
    this.name = name;
    this.bytes = 0;
    this.chunks = []; // { handle, file: File|null }
    this.writable = null;
    this.curBytes = 0;
    this.queue = Promise.resolve();
    this.outSeq = 0;
  }

  enqueue(fn) {
    const p = this.queue.then(fn);
    this.queue = p.catch(() => {});
    return p;
  }

  async rotate() {
    if (this.writable) await this.writable.close();
    const index = this.chunks.length;
    const handle = await this.dir.getFileHandle(`c${String(index).padStart(5, '0')}.bin`, { create: true });
    this.chunks.push({ handle, file: null });
    this.writable = await handle.createWritable();
    this.curBytes = 0;
  }

  /** @param {Uint8Array|Blob} data */
  append(data) {
    return this.enqueue(async () => {
      const len = data.byteLength ?? data.size;
      if (!this.writable || this.curBytes + len > CHUNK_SIZE) await this.rotate();
      const loc = { c: this.chunks.length - 1, off: this.curBytes, len };
      await this.writable.write(data);
      this.curBytes += len;
      this.bytes += len;
      return loc;
    });
  }

  /** ここまでの書き込みを確定する。以後の append は新しいファイルに書かれる */
  seal() {
    return this.enqueue(async () => {
      if (this.writable) {
        await this.writable.close();
        this.writable = null;
      }
      for (const ch of this.chunks) ch.file ??= await ch.handle.getFile();
      const files = this.chunks.map((ch) => ch.file);
      return (loc) => files[loc.c].slice(loc.off, loc.off + loc.len);
    });
  }

  /**
   * パーツ列を 1 つのファイルに書き出す。一度にメモリに載るのは 1 パーツ分だけ。
   * 書き込みキューとは独立に動くので、録画を続けたままでも実行できる
   * (読むのは seal 済みのファイルだけ)。
   * @param {(Uint8Array|Blob)[]} parts
   * @param {(done:number, total:number)=>void} [onProgress]
   * @returns {Promise<{file: File, remove: () => Promise<void>}>}
   */
  async assemble(parts, onProgress) {
    const name = `out-${++this.outSeq}.bin`;
    const handle = await this.dir.getFileHandle(name, { create: true });
    const remove = () => this.dir.removeEntry(name).catch(() => {});
    const w = await handle.createWritable();
    const total = parts.reduce((n, p) => n + sizeOf(p), 0);
    let done = 0;
    let lastReport = 0;
    try {
      // 小さいパーツ (moof など) はまとめて書く
      let batch = [];
      let batchBytes = 0;
      const flush = async () => {
        if (!batch.length) return;
        await w.write(batch.length === 1 ? batch[0] : new Blob(batch));
        batch = [];
        batchBytes = 0;
      };
      for (const p of parts) {
        const n = sizeOf(p);
        if (n >= 1 << 20) {
          await flush();
          await w.write(p);
        } else {
          batch.push(p);
          batchBytes += n;
          if (batchBytes >= 4 << 20) await flush();
        }
        done += n;
        if (onProgress && done - lastReport > 32 << 20) {
          lastReport = done;
          onProgress(done, total);
        }
      }
      await flush();
      await w.close();
    } catch (e) {
      await w.abort().catch(() => {});
      await remove();
      throw e;
    }
    onProgress?.(total, total);
    return { file: await handle.getFile(), remove };
  }

  /** 録画データのチャンクを削除する (assemble 済みで、もう録画しないとき用) */
  dropChunks() {
    return this.enqueue(async () => {
      if (this.writable) {
        await this.writable.close().catch(() => {});
        this.writable = null;
      }
      for (const ch of this.chunks) await this.dir.removeEntry(ch.handle.name).catch(() => {});
      this.chunks = [];
    });
  }

  async destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    await this.queue;
    try {
      await this.writable?.abort();
    } catch {}
    this.writable = null;
    try {
      await this.parent.removeEntry(this.name, { recursive: true });
    } catch {}
    this.releaseLock?.();
  }
}

/** 使われていない (ロックが取れる) 一時ディレクトリを削除する。削除したバイト数を返す */
export async function cleanupStale() {
  if (!opfsAvailable()) return 0;
  const parent = await rootDir();
  let freed = 0;
  for await (const [name, handle] of parent.entries()) {
    if (handle.kind !== 'directory') continue;
    try {
      await navigator.locks.request(LOCK_PREFIX + name, { ifAvailable: true }, async (lock) => {
        if (!lock) return; // 使用中
        let size = 0;
        for await (const f of handle.values()) {
          if (f.kind === 'file') size += (await f.getFile()).size;
        }
        await parent.removeEntry(name, { recursive: true });
        freed += size;
      });
    } catch {
      // 別の掃除処理と同時に動いた場合など。次回に任せる
    }
  }
  return freed;
}
