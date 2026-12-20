const $ = (id) => document.getElementById(id);
const [tab] = await browser.tabs.query({ active: true, currentWindow: true });

function showError(e) {
  $('error').hidden = false;
  $('error').textContent = e?.message ?? String(e);
}

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  e.append(...children);
  return e;
}

// ---- 権限 ----
const ALL = { origins: ['<all_urls>'] };
if (!(await browser.permissions.contains(ALL))) {
  $('perm').hidden = false;
  // ポップアップで permissions.request() を呼ぶとダイアログ表示時にポップアップが閉じるため、専用タブで行う
  $('grant').onclick = async () => {
    await browser.tabs.create({ url: browser.runtime.getURL('permissions/permissions.html') });
    window.close();
  };
}

// ---- HLS ストリーム ----
function describe(url) {
  try {
    const u = new URL(url);
    const file = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() ?? u.pathname);
    return { name: file, host: u.host };
  } catch {
    return { name: url, host: '' };
  }
}

async function renderStreams() {
  const streams = await browser.runtime.sendMessage({ type: 'get-streams', tabId: tab.id });
  $('count').textContent = streams.length ? `(${streams.length})` : '';
  $('no-streams').hidden = streams.length > 0;
  $('streams').replaceChildren(
    ...streams
      .slice()
      .reverse()
      .map((s) => {
        const d = describe(s.url);
        const rec = el('button', { className: 'primary', textContent: '録画', title: '録画タブを開く' });
        rec.onclick = () => openRecorder(s);
        const copy = el('button', { textContent: 'URL', title: 'URL をコピー' });
        copy.onclick = async () => {
          await navigator.clipboard.writeText(s.url);
          copy.textContent = '✓';
        };
        return el(
          'li',
          { title: s.url },
          el('span', { className: 'name', textContent: d.name }),
          el('span', { className: 'actions' }, rec, copy),
          el('span', {
            className: 'sub',
            textContent: `${d.host} · ${new Date(s.time).toLocaleTimeString()}`,
          }),
        );
      }),
  );
}

async function openRecorder(s) {
  const params = new URLSearchParams({
    url: s.url,
    referer: s.referer ?? '',
    origin: s.origin ?? '',
    title: tab.title ?? '',
    page: tab.url ?? '',
  });
  await browser.tabs.create({
    url: browser.runtime.getURL(`recorder/recorder.html?${params}`),
    index: tab.index + 1,
    openerTabId: tab.id,
  });
  window.close();
}

$('clear').onclick = async () => {
  await browser.runtime.sendMessage({ type: 'clear-streams', tabId: tab.id });
  renderStreams();
};

// ---- キャプチャ ----
async function inject() {
  await browser.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true },
    files: ['/content/capture.js'],
  });
}

async function callAll(func, args = []) {
  return browser.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func, args });
}
async function callFrame(frameId, func, args = []) {
  const [r] = await browser.scripting.executeScript({ target: { tabId: tab.id, frameIds: [frameId] }, func, args });
  if (r?.error) throw r.error;
  return r?.result;
}

const fmt = (s) => {
  s = Math.floor(s);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
};

async function renderVideos() {
  let results;
  try {
    await inject();
    results = await callAll(() => globalThis.__strec?.list() ?? []);
  } catch (e) {
    // about: ページや拡張のページなどでは注入できない
    $('videos').replaceChildren();
    $('no-videos').hidden = false;
    $('no-videos').textContent = `このページではキャプチャできません (${e.message})`;
    return;
  }
  const items = results.flatMap((r) => (r.result ?? []).map((v) => ({ ...v, frameId: r.frameId })));
  $('no-videos').hidden = items.length > 0;
  $('videos').replaceChildren(
    ...items.map((v) => {
      const btn = el('button', {
        className: v.recording ? '' : 'primary',
        textContent: v.recording ? '停止して保存' : 'キャプチャ',
      });
      btn.onclick = async () => {
        try {
          if (v.recording) {
            await callFrame(v.frameId, (i) => globalThis.__strec.stop(i), [v.index]);
          } else {
            // 録画データを受け取ってディスクに書き出す録画タブを裏で開く。
            // 録画タブがこのフレームのキャプチャを開始する
            const params = new URLSearchParams({
              mode: 'capture',
              tabId: String(tab.id),
              frameId: String(v.frameId),
              index: String(v.index),
              title: tab.title ?? '',
              page: tab.url ?? '',
            });
            await browser.tabs.create({
              url: browser.runtime.getURL(`recorder/recorder.html?${params}`),
              index: tab.index + 1,
              openerTabId: tab.id,
              active: false,
            });
            // 開始を待ってから表示を更新
            await new Promise((r) => setTimeout(r, 800));
          }
          renderVideos();
        } catch (e) {
          showError(e);
        }
      };
      const size = v.width ? `${v.width}×${v.height}` : '';
      const len = v.duration ? fmt(v.duration) : 'ライブ / 不明';
      const sub = v.recording
        ? el('span', { className: 'sub rec', textContent: `● 録画中 ${fmt(v.elapsed)} · ${(v.bytes / 1e6).toFixed(1)} MB` })
        : el('span', { className: 'sub', textContent: `${len}${v.paused ? ' · 一時停止中' : ''} · ${v.frameId ? 'iframe 内' : 'ページ'}` });
      return el(
        'li',
        { title: v.src },
        el('span', { className: 'name', textContent: `動画 ${v.index + 1} ${size}` }),
        el('span', { className: 'actions' }, btn),
        sub,
      );
    }),
  );
}

$('scan').onclick = () => renderVideos().catch(showError);

// ---- 録画中の一覧 (各録画タブに BroadcastChannel で問い合わせる) ----
const statusChannel = new BroadcastChannel('strec-status');
let statuses = new Map();
statusChannel.onmessage = (e) => {
  if (e.data?.type === 'status') statuses.set(e.data.id, e.data);
};

function renderRecordings() {
  const list = [...statuses.values()];
  $('recordings-section').hidden = list.length === 0;
  $('recordings').replaceChildren(
    ...list.map((r) => {
      const open = el('button', { textContent: '開く', title: '録画タブに切り替える' });
      open.onclick = async () => {
        if (r.tabId == null) return;
        const t = await browser.tabs.update(r.tabId, { active: true });
        await browser.windows.update(t.windowId, { focused: true });
        window.close();
      };
      const detail = [r.state, r.duration, r.size].filter(Boolean).join(' · ');
      return el(
        'li',
        {},
        el('span', { className: 'name', textContent: `${r.mode === 'capture' ? 'キャプチャ' : 'HLS'}: ${r.title || '(無題)'}` }),
        el('span', { className: 'actions' }, open),
        el('span', { className: `sub${r.active ? ' rec' : ''}`, textContent: detail }),
      );
    }),
  );
}

async function pollRecordings() {
  statuses = new Map();
  statusChannel.postMessage({ type: 'ping' });
  await new Promise((r) => setTimeout(r, 150));
  renderRecordings();
}

renderStreams().catch(showError);
renderVideos().catch(showError);
pollRecordings();

// 開いている間は 1 秒ごとに更新する
setInterval(() => {
  pollRecordings();
  // キャプチャ中の動画があれば経過時間・サイズを更新
  if ($('videos').querySelector('.rec')) renderVideos().catch(() => {});
}, 1000);
