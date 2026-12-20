// ffmpeg でテスト用 HLS を生成し、ローカル HTTP サーバー経由で録画 → ffprobe で検証する
// 実行: npm test  (ffmpeg / ffprobe が必要。無ければスキップ)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname } from 'node:path';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
globalThis.muxjs = require('mux.js');

const { RecordingSession } = await import('../src/lib/session.js');
const { loadPlaylist } = await import('../src/lib/hls.js');

let hasFfmpeg = true;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
  execFileSync('ffprobe', ['-version'], { stdio: 'ignore' });
} catch {
  hasFfmpeg = false;
}

let dir;
let server;
let base;

const SRC = [
  '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
  '-t', '12',
];
const ENC = ['-c:v', 'libx264', '-g', '30', '-c:a', 'aac', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod'];
const SEP = ['-map', '0:v', '-map', '1:a', '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes', '-master_pl_name', 'master.m3u8'];

function ffmpeg(sub, args) {
  mkdirSync(join(dir, sub), { recursive: true });
  execFileSync('ffmpeg', ['-loglevel', 'error', ...SRC, ...args], { cwd: dir });
}

before(() => {
  if (!hasFfmpeg) return;
  dir = mkdtempSync(join(tmpdir(), 'strec-test-'));
  ffmpeg('ts', [...ENC, 'ts/index.m3u8']);
  ffmpeg('sep', [...SEP, ...ENC, 'sep/out_%v.m3u8']);
  ffmpeg('fmp4', [...SEP, ...ENC, '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init_%v.mp4', 'fmp4/out_%v.m3u8']);
  mkdirSync(join(dir, 'enc'));
  writeFileSync(join(dir, 'enc/k.key'), randomBytes(16));
  writeFileSync(join(dir, 'enc/keyinfo'), 'k.key\nenc/k.key\n');
  // IV 省略 (sequence number 由来) のケースも試すため -hls_flags を付けない設定で生成
  ffmpeg('enc', [...ENC, '-hls_key_info_file', 'enc/keyinfo', 'enc/index.m3u8']);
  const encPl = join(dir, 'enc/index.m3u8');
  writeFileSync(encPl, readFileSync(encPl, 'utf8').replace(/,IV=0x[0-9a-f]+/i, ''));

  const liveStart = { t: 0 };
  server = createServer((req, res) => {
    // /live/index.m3u8: ts/ のセグメントを 0.6 秒ごとに 1 本ずつ公開するスライディングウィンドウ
    if (req.url.startsWith('/live/index.m3u8')) {
      if (!liveStart.t) liveStart.t = Date.now();
      const avail = Math.min(6, 1 + Math.floor((Date.now() - liveStart.t) / 600));
      const from = Math.max(0, avail - 3);
      let body = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${from}\n`;
      for (let i = from; i < avail; i++) body += `#EXTINF:2.0,\n/ts/index${i}.ts\n`;
      if (avail === 6) body += '#EXT-X-ENDLIST\n';
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(body);
      return;
    }
    const p = join(dir, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    if (!existsSync(p)) {
      res.writeHead(404).end();
      return;
    }
    const type = extname(p) === '.m3u8' ? 'application/vnd.apple.mpegurl' : 'application/octet-stream';
    res.writeHead(200, { 'content-type': type }).end(readFileSync(p));
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    r();
  }));
});

after(() => {
  server?.closeAllConnections();
  server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function record(mediaUrl, audioUrl = null, extra = {}) {
  const logs = [];
  const s = new RecordingSession({ ...extra, mediaUrl, audioUrl, log: (m, l) => logs.push(`${l ?? 'info'} ${m}`) });
  const { error } = await s.run();
  assert.equal(error, null, logs.join('\n'));
  assert.equal(s.stats().failed, 0, logs.join('\n'));
  const out = join(dir, `out-${Math.random().toString(36).slice(2)}.mp4`);
  writeFileSync(out, Buffer.concat((await s.buildParts()).map((p) => Buffer.from(p.buffer, p.byteOffset, p.length))));
  return out;
}

function probe(file) {
  const json = execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  const info = JSON.parse(json);
  // デコードエラーがないことも確認する
  execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-']);
  return info;
}

function assertAV(file) {
  const info = probe(file);
  const types = info.streams.map((s) => s.codec_type).sort();
  assert.deepEqual(types, ['audio', 'video']);
  const dur = parseFloat(info.format.duration);
  assert.ok(Math.abs(dur - 12) < 0.5, `duration ${dur}`);
  for (const s of info.streams) {
    assert.ok(Math.abs(parseFloat(s.start_time)) < 0.2, `${s.codec_type} start_time ${s.start_time}`);
  }
}

const opts = { skip: !hasFfmpeg && 'ffmpeg がありません' };

test('TS (映像+音声多重化)', opts, async () => {
  assertAV(await record(`${base}/ts/index.m3u8`));
});

test('TS 別音声レンディション', opts, async () => {
  const master = await loadPlaylist(`${base}/sep/master.m3u8`);
  assert.equal(master.type, 'master');
  const v = master.variants[0];
  const a = master.media.find((m) => m.type === 'AUDIO' && m.groupId === v.audio);
  assertAV(await record(v.url, a.url));
});

test('fMP4 別音声レンディション', opts, async () => {
  const master = await loadPlaylist(`${base}/fmp4/master.m3u8`);
  const v = master.variants[0];
  const a = master.media.find((m) => m.type === 'AUDIO' && m.groupId === v.audio);
  assertAV(await record(v.url, a.url));
});

test('AES-128 (IV 省略)', opts, async () => {
  assertAV(await record(`${base}/enc/index.m3u8`));
});

test('ライブ (スライディングウィンドウ → ENDLIST で自動終了)', opts, async () => {
  assertAV(await record(`${base}/live/index.m3u8`, null, { liveFromStart: true }));
});

// OpfsStore と同じ振る舞い (loc を返し、seal 後に Blob.slice で解決) をするテスト用ストア
class SliceStore {
  bytes = 0;
  chunks = [[]];
  sealed = [];
  curBytes = 0;
  async append(data) {
    if (this.sealed.length === this.chunks.length) {
      this.chunks.push([]);
      this.curBytes = 0;
    }
    const c = this.chunks.length - 1;
    const loc = { c, off: this.curBytes, len: data.byteLength };
    this.chunks[c].push(data.slice());
    this.curBytes += data.byteLength;
    this.bytes += data.byteLength;
    return loc;
  }
  async seal() {
    for (let i = this.sealed.length; i < this.chunks.length; i++) this.sealed.push(new Blob(this.chunks[i]));
    const files = this.sealed.slice();
    return (loc) => files[loc.c].slice(loc.off, loc.off + loc.len);
  }
  async destroy() {}
}

async function writeParts(parts, out) {
  const buf = Buffer.from(await new Blob(parts).arrayBuffer());
  writeFileSync(out, buf);
}

test('ファイル分割ストア + 途中保存 (別音声)', opts, async () => {
  const master = await loadPlaylist(`${base}/sep/master.m3u8`);
  const v = master.variants[0];
  const a = master.media.find((m) => m.type === 'AUDIO' && m.groupId === v.audio);
  const store = new SliceStore();
  // 4 セグメント処理した時点で一度保存 (seal) し、最後まで録画して再度保存
  let midParts = null;
  const s = new RecordingSession({
    mediaUrl: v.url, audioUrl: a.url, store, concurrency: 1,
    onProgress: () => {
      if (!midParts && s.stats().done >= 4) midParts = s.buildParts();
    },
  });
  assert.equal((await s.run()).error, null);
  const mid = join(dir, 'mid.mp4');
  await writeParts(await midParts, mid);
  const out = join(dir, 'slice.mp4');
  await writeParts(await s.buildParts(), out);
  assert.ok(store.chunks.length >= 2, 'seal 後は新しいチャンクに書かれる');
  assertAV(out);
  probe(mid); // 途中保存分もデコードできる
});

test('録画途中の停止でハングしない', opts, async () => {
  const s = new RecordingSession({ mediaUrl: `${base}/live/index.m3u8`, liveFromStart: true });
  const running = s.run();
  await new Promise((r) => setTimeout(r, 800));
  s.stop();
  const res = await Promise.race([running, new Promise((r) => setTimeout(() => r('timeout'), 3000))]);
  assert.notEqual(res, 'timeout');
  assert.equal(res.error, null);
  probe(await (async () => {
    const out = join(dir, 'stopped.mp4');
    await writeParts(await s.buildParts(), out);
    return out;
  })());
});
