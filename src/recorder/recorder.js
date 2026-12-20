// 録画タブ
//   mode=hls     : HLS を録画して MP4 で保存 (既定)
//   mode=capture : 元タブの <video> をキャプチャし、送られてくる WebM チャンクを保存
//
// 録画データは OPFS (ディスク) に書き出し、保存時は File.slice() を並べた Blob を
// ダウンロードするので、数 GB〜数十 GB でもメモリをほとんど使わない。

import { loadPlaylist } from '../lib/hls.js';
import { RecordingSession } from '../lib/session.js';
import { OpfsStore, MemoryStore, opfsAvailable, cleanupStale } from '../lib/store.js';
import { patchWebmDuration } from '../lib/webm.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const mode = params.get('mode') === 'capture' ? 'capture' : 'hls';
const srcUrl = params.get('url');
const pageTitle = params.get('title') || '';
const pageUrl = params.get('page') || '';
const sessionId = `${mode}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

let store = null;
let active = false; // 録画中
let downloading = 0; // 進行中のダウンロード数
let lastSaved = null; // 最後に保存したファイル { file, filename, type } (もう一度保存用)

// ---- ログ・表示 ----
function log(msg, level = 'info') {
  const line = document.createElement('div');
  line.className = `l-${level}`;
  line.textContent = `${new Date().toLocaleTimeString()} ${msg}`;
  $('log').append(line);
  $('log').scrollTop = $('log').scrollHeight;
  if (level === 'error') console.error(msg);
}

const fmtTime = (s) => {
  s = Math.floor(s);
  const h = Math.floor(s / 3600);
  const m = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0');
  return `${h ? `${h}:` : ''}${m}:${String(s % 60).padStart(2, '0')}`;
};
const fmtSize = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${(n / 1e6).toFixed(1)} MB`);
const fmtBw = (b) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} Mbps` : `${Math.round(b / 1e3)} kbps`);

function sanitize(name) {
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 120);
}
function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function baseName() {
  return sanitize($('filename').value) || sanitize(`${pageTitle || 'stream'}-${stamp()}`) || 'stream';
}

// ---- 一時保存先 ----
async function openStore() {
  if (opfsAvailable()) {
    try {
      // 永続化すると容量の上限が「ディスク空き容量の半分程度」まで広がる
      // (既定のベストエフォートでは約 10 GB)。unlimitedStorage 権限があるので確認なしで通る
      await navigator.storage.persist().catch(() => false);
      const freed = await cleanupStale();
      if (freed) log(`以前の一時ファイル ${fmtSize(freed)} を削除しました`);
      return await OpfsStore.open(sessionId);
    } catch (e) {
      log(`ディスクに一時保存できません (${e.message})。メモリに保存します`, 'warn');
    }
  }
  return new MemoryStore();
}

let lowSpaceWarned = false;
async function showStorage() {
  const kind = store instanceof OpfsStore ? 'ディスク (OPFS)' : 'メモリ';
  let text = `一時保存先: ${kind}`;
  try {
    const { usage, quota } = await navigator.storage.estimate();
    if (quota) {
      const free = Math.max(0, quota - usage);
      text += ` · 使用 ${fmtSize(usage)} / 空き 約 ${fmtSize(free)}`;
      if (active && free < 1e9 && !lowSpaceWarned) {
        lowSpaceWarned = true;
        log('一時保存先の空き容量が 1 GB を切りました。容量が尽きると録画は停止し、そこまでの分が保存されます', 'warn');
      }
    }
  } catch {}
  $('storage').textContent = text;
}

// ---- ダウンロード ----
/**
 * Blob パーツ列を 1 ファイルに書き出してからダウンロードする。
 * (多数のパーツからなる Blob を直接ダウンロードすると Firefox がメモリに展開するため)
 * @param {object} opt
 * @param {boolean} [opt.final] 最終保存。書き出し後に録画データのチャンクを削除してディスクを空ける
 */
async function saveParts(parts, filename, type, { final = false } = {}) {
  let out;
  const status = $('status').textContent;
  try {
    out = await store.assemble(parts, (done, total) => {
      $('status').textContent = `ファイルを書き出し中 ${Math.floor((done / total) * 100)}%`;
    });
  } catch (e) {
    // 空き容量不足など。メモリを多く使うが、パーツのまま直接ダウンロードする
    log(`ファイルの書き出しに失敗しました (${e.message})。直接ダウンロードします`, 'warn');
    out = { file: new Blob(parts), remove: async () => {} };
  } finally {
    $('status').textContent = status;
  }
  const file = new Blob([out.file], { type });
  if (final) {
    await store.dropChunks();
    lastSaved = { file, filename, type };
  }
  // 途中保存のファイルはダウンロードが終わったら消す
  await download(file, filename, final ? null : out.remove);
}

async function download(blob, filename, onFinished) {
  const url = URL.createObjectURL(blob);
  try {
    const id = await browser.downloads.download({ url, filename, saveAs: false });
    downloading++;
    log(`保存を開始しました: ${filename} (${fmtSize(blob.size)})`);
    const onChanged = (d) => {
      if (d.id !== id || !d.state || d.state.current === 'in_progress') return;
      browser.downloads.onChanged.removeListener(onChanged);
      URL.revokeObjectURL(url);
      downloading--;
      onFinished?.();
      if (d.state.current === 'complete') log(`保存しました: ${filename}`);
      else log('ダウンロードが中断されました', 'error');
      updateButtons();
      showStorage();
    };
    browser.downloads.onChanged.addListener(onChanged);
  } catch (e) {
    URL.revokeObjectURL(url);
    onFinished?.();
    log(`ダウンロードに失敗: ${e.message}`, 'error');
  }
  updateButtons();
}

function updateButtons() {
  $('save-again').hidden = active || !lastSaved;
  $('discard').hidden = active || !(store instanceof OpfsStore) || store.destroyed;
  $('discard').disabled = downloading > 0;
  $('discard').title = downloading ? 'ダウンロード中は削除できません' : 'ディスク上の一時ファイルを削除します';
}

$('save-again').onclick = () => lastSaved && download(lastSaved.file, lastSaved.filename);
$('discard').onclick = async () => {
  await store.destroy();
  lastSaved = null;
  log('一時ファイルを削除しました');
  updateButtons();
  showStorage();
};

window.addEventListener('beforeunload', (e) => {
  if (active || downloading > 0) e.preventDefault();
});
// タブを閉じたら一時ファイルを消す (間に合わなければ次回起動時に削除される)
window.addEventListener('pagehide', () => {
  store?.destroy();
});

function header() {
  $('title').textContent = pageTitle || 'Strec 録画';
  if (pageUrl) {
    $('page').href = pageUrl;
    $('page').textContent = pageUrl;
  }
}

// =====================================================================
// HLS モード
// =====================================================================
let session = null;
let master = null;

async function initHls() {
  if (!srcUrl) {
    log('URL が指定されていません', 'error');
    return;
  }
  document.title = `録画: ${pageTitle || srcUrl}`;
  header();
  $('src').textContent = srcUrl;
  $('setup').hidden = false;
  $('filename').value = sanitize(`${pageTitle || 'stream'}-${stamp()}`);

  // この録画タブからのリクエストに付ける Referer / Origin を登録する
  await browser.runtime.sendMessage({
    type: 'register-recorder',
    referer: params.get('referer') || pageUrl || null,
    origin: params.get('origin') || null,
  });

  try {
    const pl = await loadPlaylist(srcUrl);
    if (pl.type === 'master') {
      master = pl;
      setupMaster(pl);
    } else {
      log(`メディアプレイリスト: ${pl.segments.length} セグメント${pl.endList ? '' : ' (ライブ)'}`);
      $('live-row').hidden = pl.endList;
    }
    $('start').disabled = false;
  } catch (e) {
    log(`プレイリストを取得できません: ${e.message}`, 'error');
    log('ページを再読み込みしてから、もう一度ポップアップから録画を開始してください', 'warn');
  }
}

function setupMaster(pl) {
  log(`マスタープレイリスト: ${pl.variants.length} 画質`);
  const sel = $('variant');
  sel.replaceChildren(
    ...pl.variants.map((v, i) => {
      const parts = [v.resolution ?? '音声のみ/不明', fmtBw(v.bandwidth)];
      if (v.frameRate) parts.push(`${v.frameRate}fps`);
      if (v.codecs) parts.push(v.codecs);
      return new Option(parts.join(' · '), String(i));
    }),
  );
  $('variant-row').hidden = false;
  sel.onchange = updateAudioOptions;
  updateAudioOptions();
  // ライブかどうかは録画を始めるまで分からないので、チェックボックスは常に表示する
  $('live-row').hidden = false;
}

function updateAudioOptions() {
  const v = master.variants[Number($('variant').value)];
  const group = master.media.filter((m) => m.type === 'AUDIO' && m.groupId === v.audio);
  const withUri = group.filter((m) => m.url);
  const sel = $('audio');
  if (!withUri.length) {
    $('audio-row').hidden = true;
    sel.replaceChildren();
    return;
  }
  const opts = withUri.map((m) => {
    const label = [m.name, m.language].filter(Boolean).join(' / ') || m.url;
    const o = new Option(label, m.url);
    if (m.default) o.selected = true;
    return o;
  });
  // URI のない音声 = 映像側に多重化されている
  if (group.length > withUri.length) opts.unshift(new Option('映像に含まれる音声', ''));
  sel.replaceChildren(...opts);
  $('audio-row').hidden = false;
}

async function startHls() {
  let mediaUrl = srcUrl;
  let audioUrl = null;
  if (master) {
    const v = master.variants[Number($('variant').value)];
    mediaUrl = v.url;
    audioUrl = $('audio-row').hidden ? null : $('audio').value || null;
  }
  $('setup').hidden = true;
  $('progress').hidden = false;
  active = true;
  updateButtons();

  store = await openStore();
  showStorage();
  log(`録画開始: ${mediaUrl}${audioUrl ? `\n  + 音声: ${audioUrl}` : ''}`);

  session = new RecordingSession({
    mediaUrl,
    audioUrl,
    store,
    liveFromStart: $('live-from-start').checked,
    concurrency: Math.min(16, Math.max(1, Number($('concurrency').value) || 4)),
    log,
    onProgress: renderHls,
  });
  renderHls();
  const ticker = setInterval(renderHls, 1000);
  const storageTicker = setInterval(showStorage, 10000);
  const { error } = await session.run();
  clearInterval(ticker);
  clearInterval(storageTicker);
  active = false;
  renderHls(true);

  if (error) log(`録画を中断しました: ${error.message}。ここまでの分を保存します`, 'error');
  await saveHls(`${baseName()}.mp4`, true);
  $('stop').hidden = true;
  $('save-now').hidden = true;
  updateButtons();
  showStorage();
}

let lastRender = 0;
function renderHls(force) {
  if (!session) return;
  // onProgress は頻繁に呼ばれるので間引く
  const now = performance.now();
  if (!force && now - lastRender < 200) return;
  lastRender = now;

  const s = session.stats();
  $('s-duration').textContent = fmtTime(s.duration);
  $('s-size').textContent = fmtSize(s.bytes);
  $('s-segments').textContent = s.total ? `${s.done} / ${s.total}` : String(s.done);
  $('s-failed').textContent = String(s.failed);
  if (s.total) {
    $('bar').max = s.total;
    $('bar').value = s.done;
  } else if (!s.finished) {
    $('bar').removeAttribute('value'); // ライブは不定表示
  } else {
    $('bar').max = 1;
    $('bar').value = 1;
  }
  $('save-now').hidden = !s.live || s.finished;
  $('status').textContent = s.finished
    ? '完了'
    : s.live
      ? '● ライブ録画中'
      : `ダウンロード中 ${s.total ? Math.floor((s.done / s.total) * 100) : 0}%`;
  document.title = `${s.finished ? '✓' : '●'} ${fmtTime(s.duration)} ${pageTitle}`;
}

async function saveHls(filename, final = false) {
  try {
    const parts = await session.buildParts();
    await saveParts(parts, filename, 'video/mp4', { final });
  } catch (e) {
    log(`保存できません: ${e.message}`, 'error');
  }
}

// =====================================================================
// キャプチャモード
// =====================================================================
const cap = {
  port: null,
  locs: [],
  bytes: 0,
  started: 0,
  durationMs: 0,
  mimeType: 'video/webm',
  writing: Promise.resolve(),
  ended: false,
};

async function initCapture() {
  const tabId = Number(params.get('tabId'));
  const frameId = Number(params.get('frameId'));
  const index = Number(params.get('index'));
  document.title = `キャプチャ: ${pageTitle}`;
  header();
  $('src').textContent = 'キャプチャモード (実時間録画)';
  $('progress').hidden = false;
  $('s-third-label').textContent = '解像度';
  $('s-fourth-label').textContent = '形式';
  $('s-segments').textContent = '-';
  $('s-failed').textContent = 'WebM';
  $('save-now').hidden = true;
  $('bar').removeAttribute('value');
  $('filename').value = sanitize(`${pageTitle || 'capture'}-${stamp()}`);

  store = await openStore();
  showStorage();

  const portName = `strec-capture:${sessionId}`;
  const connected = new Promise((resolve) => {
    browser.runtime.onConnect.addListener(function onConnect(port) {
      if (port.name !== portName) return;
      browser.runtime.onConnect.removeListener(onConnect);
      resolve(port);
    });
  });

  try {
    await browser.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, files: ['/content/capture.js'] });
    const [r] = await browser.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: (i, port) => globalThis.__strec.start(i, { port }),
      args: [index, portName],
    });
    if (r?.error) throw r.error;
  } catch (e) {
    $('status').textContent = '開始できませんでした';
    $('stop').hidden = true;
    log(`キャプチャを開始できません: ${e.message ?? e}`, 'error');
    return;
  }

  const port = await connected;
  cap.port = port;
  cap.started = Date.now();
  active = true;
  updateButtons();
  log('キャプチャを開始しました。元のタブで動画を再生したままにしてください');

  port.onMessage.addListener((m) => {
    if (m.type === 'begin') {
      cap.mimeType = (m.mimeType || 'video/webm').split(';')[0];
      if (m.width) $('s-segments').textContent = `${m.width}×${m.height}`;
      log(`形式: ${m.mimeType}`);
    } else if (m.type === 'chunk') {
      const data = new Uint8Array(m.data);
      cap.bytes += data.length;
      cap.writing = cap.writing.then(async () => {
        try {
          cap.locs.push(await store.append(data));
        } catch (e) {
          log(`一時ファイルへの書き込みに失敗しました: ${e.message}。録画を停止します`, 'error');
          port.postMessage({ type: 'stop' });
        }
      });
    } else if (m.type === 'end') {
      cap.durationMs = m.durationMs;
      finishCapture();
    }
  });
  // 元のタブが閉じられた・遷移した場合
  port.onDisconnect.addListener(() => {
    if (!cap.ended) {
      log('元のページとの接続が切れました。ここまでの分を保存します', 'warn');
      finishCapture();
    }
  });

  const ticker = setInterval(() => {
    if (cap.ended) return clearInterval(ticker);
    $('s-duration').textContent = fmtTime((Date.now() - cap.started) / 1000);
    $('s-size').textContent = fmtSize(cap.bytes);
    $('status').textContent = '● キャプチャ中';
    document.title = `● ${fmtTime((Date.now() - cap.started) / 1000)} ${pageTitle}`;
  }, 1000);
  setInterval(showStorage, 10000);
}

async function finishCapture() {
  if (cap.ended) return;
  cap.ended = true;
  active = false;
  cap.durationMs ||= Date.now() - cap.started;
  $('status').textContent = '保存中…';
  $('stop').hidden = true;
  await cap.writing;
  if (!cap.locs.length) {
    log('データがありません', 'error');
    $('status').textContent = '失敗';
    updateButtons();
    return;
  }
  const resolve = await store.seal();
  const parts = cap.locs.map(resolve);

  // 先頭チャンクに Duration を書き込む (先頭だけメモリに読む)
  try {
    const head = new Uint8Array(await parts[0].arrayBuffer());
    const patched = patchWebmDuration(head, cap.durationMs);
    if (patched) parts[0] = patched;
    else log('WebM の長さ情報を書き込めませんでした (再生には影響しません)', 'warn');
  } catch (e) {
    log(`WebM の長さ情報の書き込みに失敗: ${e.message}`, 'warn');
  }

  $('s-duration').textContent = fmtTime(cap.durationMs / 1000);
  $('s-size').textContent = fmtSize(cap.bytes);
  $('bar').max = 1;
  $('bar').value = 1;
  $('status').textContent = '完了';
  document.title = `✓ ${fmtTime(cap.durationMs / 1000)} ${pageTitle}`;
  await saveParts(parts, `${baseName()}.webm`, cap.mimeType, { final: true });
  showStorage();
}

// =====================================================================
// ポップアップへの状態通知 (拡張内のページ同士は BroadcastChannel で通信できる)
// =====================================================================
const statusChannel = new BroadcastChannel('strec-status');
let myTabId = null;
browser.tabs.getCurrent().then((t) => (myTabId = t?.id ?? null));
statusChannel.onmessage = (e) => {
  if (e.data?.type !== 'ping') return;
  const started = !$('progress').hidden;
  statusChannel.postMessage({
    type: 'status',
    id: sessionId,
    tabId: myTabId,
    mode,
    title: pageTitle,
    active,
    state: started ? $('status').textContent : '設定中 (録画開始前)',
    duration: started ? $('s-duration').textContent : '',
    size: started ? $('s-size').textContent : '',
  });
};

// =====================================================================

$('start').onclick = () =>
  startHls().catch((e) => {
    active = false;
    log(e.message, 'error');
  });

$('stop').onclick = () => {
  $('stop').disabled = true;
  log('停止しています…');
  if (mode === 'hls') session?.stop();
  else cap.port?.postMessage({ type: 'stop' });
};

$('save-now').onclick = () => {
  if (session) saveHls(`${baseName()}-part-${stamp()}.mp4`);
};

if (mode === 'capture') initCapture();
else initHls();
