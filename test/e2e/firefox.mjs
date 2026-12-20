// Firefox 実機での E2E テスト (WebDriver BiDi で操作する)
//   npm run test:e2e
// 必要: Firefox (FIREFOX_BIN で指定可), ffmpeg, ffprobe
//
//  1. 拡張を一時インストールし、テストページで m3u8 が検出されることを確認
//  2. 録画タブで HLS (別音声) を録画し、保存された MP4 を ffprobe で検証
//     あわせて、セグメント取得に元ページの Referer が付いていることを確認
//  3. キャプチャモードで <video> を録画し、保存された WebM (Duration 付き) を検証
//  4. (LARGE=<MB> のとき) 大きな HLS を録画し、Firefox のメモリ使用量がファイルサイズに比例しないことを確認

import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, extname, resolve } from 'node:path';
import assert from 'node:assert/strict';

const FIREFOX = process.env.FIREFOX_BIN ?? (process.platform === 'darwin'
  ? '/Applications/Firefox.app/Contents/MacOS/firefox'
  : 'firefox');
const SRC_DIR = resolve(import.meta.dirname, '../../src');
const EXT_ID = 'strec@mikuta0407';
const EXT_UUID = '6d1f3a52-8c4e-4b8e-9f0a-0e2c7b9d1a11';
const BIDI_PORT = 9333;

const work = mkdtempSync(join(tmpdir(), 'strec-e2e-'));
const fixtures = join(work, 'fx');
const downloads = join(work, 'dl');
const profile = join(work, 'profile');
for (const d of [fixtures, downloads, profile]) mkdirSync(d);

let ff;
let server;
function cleanup() {
  ff?.kill();
  server?.closeAllConnections?.();
  server?.close();
  if (!process.env.KEEP) rmSync(work, { recursive: true, force: true });
}
process.on('exit', cleanup);
setTimeout(() => {
  console.error('✖ タイムアウト');
  process.exit(1);
}, 240_000).unref();

const step = (msg) => console.log(`• ${msg}`);

// ---- フィクスチャ ----
step('テスト用の動画を生成');
const SRC = ['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100', '-t', '12'];
mkdirSync(join(fixtures, 'sep'));
execFileSync('ffmpeg', ['-loglevel', 'error', ...SRC, '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-g', '30', '-c:a', 'aac',
  '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes',
  '-master_pl_name', 'master.m3u8', 'sep/out_%v.m3u8'], { cwd: fixtures });
execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30', '-f', 'lavfi', '-i', 'sine',
  '-t', '60', '-c:v', 'libvpx', '-b:v', '500k', '-c:a', 'libopus', 'clip.webm'], { cwd: fixtures });
writeFileSync(join(fixtures, 'page.html'), `<!doctype html><meta charset="utf-8"><title>E2E Page</title>
<video id="v" src="/clip.webm" autoplay loop muted playsinline width="320" height="240"></video>
<script>fetch('/sep/master.m3u8').then((r) => r.text());</script>`);

// ---- HTTP サーバー (セグメント取得時の Referer を記録) ----
const referers = new Set();
server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = join(fixtures, path);
  if (path.endsWith('.ts')) referers.add(req.headers.referer ?? '(none)');
  if (!existsSync(file)) return res.writeHead(404).end();
  const types = { '.m3u8': 'application/vnd.apple.mpegurl', '.html': 'text/html', '.webm': 'video/webm', '.ts': 'video/mp2t' };
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---- Firefox ----
step('Firefox を起動');
writeFileSync(join(profile, 'user.js'), [
  ['extensions.webextensions.uuids', JSON.stringify({ [EXT_ID]: EXT_UUID })],
  ['browser.download.dir', downloads],
  ['browser.download.folderList', 2],
  ['browser.download.useDownloadDir', true],
  ['browser.download.always_ask_before_handling_new_types', false],
  ['media.autoplay.default', 0],
  ['media.autoplay.blocking_policy', 0],
].map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'));
ff = spawn(FIREFOX, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', String(BIDI_PORT), '--remote-allow-system-access'], {
  stdio: 'ignore',
  env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
});

let ws;
for (let i = 0; i < 60 && !ws; i++) {
  await new Promise((r) => setTimeout(r, 500));
  try {
    const s = new WebSocket(`ws://127.0.0.1:${BIDI_PORT}/session`);
    await new Promise((res, rej) => {
      s.onopen = res;
      s.onerror = rej;
    });
    ws = s;
  } catch {}
}
assert.ok(ws, 'WebDriver BiDi に接続できません');
let seq = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m);
    pending.delete(m.id);
  }
};
async function send(method, params = {}) {
  const m = await new Promise((r) => {
    const id = ++seq;
    pending.set(id, r);
    ws.send(JSON.stringify({ id, method, params }));
  });
  if (m.type === 'error') throw new Error(`${method}: ${m.error} ${m.message}`);
  return m.result;
}
async function evaluate(context, expression) {
  const r = await send('script.evaluate', { expression, target: { context }, awaitPromise: true });
  if (r.type === 'exception') throw new Error(`evaluate: ${r.exceptionDetails.text}`);
  return r.result.value;
}
async function waitFor(context, expression, timeout = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const v = await evaluate(context, expression).catch(() => null);
    if (v) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
  const logText = await evaluate(context, `document.getElementById('log')?.innerText ?? ''`).catch(() => '');
  throw new Error(`待機がタイムアウト: ${expression}\n${logText}`);
}
const waitDownload = async (ext) => {
  const t0 = Date.now();
  while (Date.now() - t0 < 30_000) {
    const f = readdirSync(downloads).find((n) => n.endsWith(ext));
    if (f) return join(downloads, f);
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`${ext} がダウンロードされません`);
};

await send('session.new', { capabilities: {} });
await send('webExtension.install', { extensionData: { type: 'path', path: SRC_DIR } });
const EXT = `moz-extension://${EXT_UUID}`;

// BiDi からは moz-extension:// に直接遷移できないので、ブラウザ本体 (chrome) 側でタブを開く
const chromeTree = await send('browsingContext.getTree', { 'moz:scope': 'chrome' });
const chromeWin = chromeTree.contexts[0].context;
async function openExtTab(path) {
  const before = new Set((await send('browsingContext.getTree')).contexts.map((c) => c.context));
  await send('script.evaluate', {
    expression: `gBrowser.selectedTab = gBrowser.addTab(${JSON.stringify(EXT + path)}, {
      triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); true`,
    target: { context: chromeWin },
    awaitPromise: false,
  });
  for (let i = 0; i < 50; i++) {
    const tree = await send('browsingContext.getTree');
    const added = tree.contexts.find((c) => !before.has(c.context));
    if (added && added.url.startsWith(EXT)) return added.context;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`タブが開けません: ${path}`);
}

// ---- 1. 検出 ----
step('m3u8 の検出');
const { contexts } = await send('browsingContext.getTree');
const page = contexts[0].context;
await send('browsingContext.navigate', { context: page, url: `${base}/page.html`, wait: 'complete' });
let ext = await openExtTab('/recorder/recorder.html');
const pageTabId = await waitFor(ext, `browser.tabs.query({}).then((t) => t.find((x) => x.url === '${base}/page.html')?.id)`);
const streams = await waitFor(ext, `browser.runtime.sendMessage({ type: 'get-streams', tabId: ${pageTabId} })
  .then((s) => s.length ? JSON.stringify(s) : null)`);
const detected = JSON.parse(streams);
assert.equal(detected[0].url, `${base}/sep/master.m3u8`);
assert.equal(detected[0].referer, `${base}/page.html`);
console.log('  ✔ 検出:', detected[0].url);

// ---- 2. HLS 録画 ----
step('HLS 録画 (別音声レンディション)');
const q = new URLSearchParams({ url: detected[0].url, referer: detected[0].referer, title: 'e2e-hls', page: `${base}/page.html` });
await send('browsingContext.close', { context: ext });
ext = await openExtTab(`/recorder/recorder.html?${q}`);
await waitFor(ext, `!document.getElementById('start').disabled`);
await evaluate(ext, `document.getElementById('filename').value = 'e2e-hls'; document.getElementById('start').click(); true`);
await waitFor(ext, `document.getElementById('log').innerText.includes('保存しました')`);
const storage = await evaluate(ext, `document.getElementById('storage').textContent`);
console.log(`  ${storage}`);
assert.match(storage, /ディスク/, 'OPFS に書き出していること');
const mp4 = await waitDownload('.mp4');
const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', mp4]));
execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', mp4, '-f', 'null', '-']);
assert.deepEqual(info.streams.map((s) => s.codec_type).sort(), ['audio', 'video']);
assert.ok(Math.abs(parseFloat(info.format.duration) - 12) < 0.5, `duration ${info.format.duration}`);
assert.deepEqual([...referers], [`${base}/page.html`], `Referer: ${[...referers]}`);
console.log(`  ✔ ${mp4} (${info.format.duration}s, Referer 付け直し OK)`);

// 一時ファイルの削除
await evaluate(ext, `document.getElementById('discard').click(); true`);
await waitFor(ext, `document.getElementById('log').innerText.includes('一時ファイルを削除しました')`);
console.log('  ✔ 一時ファイルを削除');

// ---- 3. キャプチャ ----
step('キャプチャモード (5 秒)');
const cq = new URLSearchParams({ mode: 'capture', tabId: String(pageTabId), frameId: '0', index: '0', title: 'e2e-capture', page: `${base}/page.html` });
await send('browsingContext.close', { context: ext, promptUnload: false });
ext = await openExtTab(`/recorder/recorder.html?${cq}`);
await waitFor(ext, `document.getElementById('log').innerText.includes('キャプチャを開始しました')`, 15_000);
await new Promise((r) => setTimeout(r, 5000));
await evaluate(ext, `document.getElementById('stop').click(); true`);
await waitFor(ext, `document.getElementById('log').innerText.includes('保存しました')`);
const webm = await waitDownload('.webm');
console.log((await evaluate(ext, `document.getElementById('log').innerText`)).split('\n').map((l) => `    ${l}`).join('\n'));
const winfo = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', webm]));
execFileSync('ffmpeg', ['-v', 'error', '-i', webm, '-f', 'null', '-']);
const wdur = parseFloat(winfo.format.duration);
assert.ok(winfo.streams.some((s) => s.codec_type === 'video'), 'WebM に映像がある');
assert.ok(wdur > 3 && wdur < 8, `WebM duration ${winfo.format.duration}`);
console.log(`  ✔ ${webm} (${winfo.format.duration}s, ${winfo.streams.map((s) => s.codec_name).join('+')})`);

// ---- 4. 大容量 ----
if (process.env.LARGE) {
  const targetMB = Number(process.env.LARGE) || 1500;
  const bitrate = 40; // Mbps
  const seconds = Math.ceil((targetMB * 8) / bitrate);
  step(`大容量 HLS (${targetMB} MB 程度, ${seconds} 秒) を生成`);
  mkdirSync(join(fixtures, 'big'));
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine',
    '-t', String(seconds), '-c:v', 'libx264', '-preset', 'ultrafast', '-b:v', `${bitrate}M`, '-minrate', `${bitrate}M`,
    '-maxrate', `${bitrate}M`, '-bufsize', `${bitrate}M`, '-x264-params', 'nal-hrd=cbr', '-g', '60', '-c:a', 'aac',
    '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', 'big/index.m3u8'], { cwd: fixtures });
  const srcBytes = readdirSync(join(fixtures, "big")).reduce((n, f) => n + statSync(join(fixtures, "big", f)).size, 0);

  const rss = () => {
    // Firefox の全プロセスの RSS 合計 (MB)
    const out = execFileSync('ps', ['-axo', 'rss=,command=']).toString();
    return out.split('\n').filter((l) => l.includes(profile)).reduce((n, l) => n + parseInt(l, 10), 0) / 1024;
  };
  await send('browsingContext.close', { context: ext, promptUnload: false });
  await new Promise((r) => setTimeout(r, 2000));
  const baseline = rss();
  step(`録画 (元データ ${(srcBytes / 1e6).toFixed(0)} MB, 開始前 RSS ${baseline.toFixed(0)} MB)`);
  const bq = new URLSearchParams({ url: `${base}/big/index.m3u8`, title: 'e2e-big', page: `${base}/page.html` });
  ext = await openExtTab(`/recorder/recorder.html?${bq}`);
  await waitFor(ext, `!document.getElementById('start').disabled`);
  await evaluate(ext, `document.getElementById('filename').value = 'e2e-big'; document.getElementById('start').click(); true`);
  let peak = baseline;
  const t0 = Date.now();
  const timeline = [];
  for (;;) {
    const now = rss();
    peak = Math.max(peak, now);
    if (process.env.DEBUG) {
      const st = await evaluate(ext, `document.getElementById('status').textContent`).catch(() => '?');
      timeline.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${st} RSS ${Math.round(now)} MB`);
    }
    const done = await evaluate(ext, `document.getElementById('log').innerText.includes('保存しました')`).catch(() => false);
    if (done) break;
    if (Date.now() - t0 > 180_000) throw new Error('大容量録画がタイムアウト');
    await new Promise((r) => setTimeout(r, 500));
  }
  if (process.env.DEBUG) {
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      timeline.push(`after+${i + 1}s RSS ${Math.round(rss())} MB`);
    }
    console.log(timeline.join('\n'));
  }
  const bigFile = join(downloads, readdirSync(downloads).find((n) => n.startsWith('e2e-big')));
  const outBytes = statSync(bigFile).size;
  const binfo = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', bigFile]));
  console.log(`  出力 ${(outBytes / 1e6).toFixed(0)} MB / ${parseFloat(binfo.format.duration).toFixed(1)} s, ` +
    `所要 ${((Date.now() - t0) / 1000).toFixed(1)} s, RSS ピーク ${peak.toFixed(0)} MB (+${(peak - baseline).toFixed(0)} MB)`);
  assert.ok(Math.abs(parseFloat(binfo.format.duration) - seconds) < 1, `duration ${binfo.format.duration}`);
  assert.ok(peak - baseline < outBytes / 1e6 / 2, 'メモリ増加が出力サイズの半分未満');
  console.log('  ✔ 大容量でもメモリ使用量はファイルサイズに比例しない');
}

console.log('\n✔ E2E テストがすべて成功しました');
process.exit(0);
