// バックグラウンド (イベントページ)
//  - m3u8 リクエストの検出とタブごとの記録、バッジ表示
//  - 録画タブからのリクエストに元ページの Referer / Origin を付け直す
//  - 起動時に、異常終了などで残った録画の一時ファイル (OPFS) を削除
//
// イベントページは停止・再開されるため、状態は storage.session に保存する。

import { cleanupStale } from '../lib/store.js';

const EXT_ORIGIN = browser.runtime.getURL('').replace(/\/$/, '');
const MAX_PER_TAB = 50;
const M3U8_URL = /\.m3u8(\?|#|$)/i;
const M3U8_TYPE = /mpegurl/i;

// ---- 状態 (storage.session と同期するキャッシュ) ----
let state = null; // { tabs: {[tabId]: Stream[]}, recorders: {[tabId]: {referer, origin}} }
let saving = Promise.resolve();

async function load() {
  if (!state) {
    const s = await browser.storage.session.get(['tabs', 'recorders']);
    state ??= { tabs: s.tabs ?? {}, recorders: s.recorders ?? {} };
  }
  return state;
}
function persist() {
  saving = saving.then(() =>
    browser.storage.session.set({ tabs: state.tabs, recorders: state.recorders }),
  );
  return saving;
}

function updateBadge(tabId) {
  const n = state?.tabs[tabId]?.length ?? 0;
  browser.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
  browser.action.setBadgeBackgroundColor({ tabId, color: '#d93025' }).catch(() => {});
}

function header(headers, name) {
  return headers?.find((h) => h.name.toLowerCase() === name)?.value ?? null;
}

function isOwnRequest(details) {
  return (details.originUrl ?? '').startsWith(EXT_ORIGIN) || (details.documentUrl ?? '').startsWith(EXT_ORIGIN);
}

async function addStream(details, referer, origin) {
  if (details.tabId < 0) return;
  await load();
  const list = (state.tabs[details.tabId] ??= []);
  if (list.some((s) => s.url === details.url)) return;
  list.push({
    url: details.url,
    referer: referer ?? details.documentUrl ?? details.originUrl ?? null,
    origin: origin,
    pageUrl: details.documentUrl ?? details.originUrl ?? null,
    frameId: details.frameId,
    time: Date.now(),
  });
  if (list.length > MAX_PER_TAB) list.shift();
  updateBadge(details.tabId);
  await persist();
}

// ---- 検出 (URL が .m3u8) と、録画タブのヘッダ書き換え ----
browser.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (isOwnRequest(details)) return rewriteForRecorder(details);
    if (M3U8_URL.test(details.url)) {
      addStream(details, header(details.requestHeaders, 'referer'), header(details.requestHeaders, 'origin'));
    }
    return undefined;
  },
  { urls: ['<all_urls>'] },
  ['blocking', 'requestHeaders'],
);

async function rewriteForRecorder(details) {
  await load();
  const rec = state.recorders[details.tabId];
  if (!rec) return {};
  const headers = details.requestHeaders.filter((h) => !['referer', 'origin'].includes(h.name.toLowerCase()));
  if (rec.referer) headers.push({ name: 'Referer', value: rec.referer });
  if (rec.origin) headers.push({ name: 'Origin', value: rec.origin });
  return { requestHeaders: headers };
}

// ---- 検出 (Content-Type が mpegurl。拡張子のない m3u8 向け) ----
browser.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (isOwnRequest(details) || M3U8_URL.test(details.url)) return;
    if (M3U8_TYPE.test(header(details.responseHeaders, 'content-type') ?? '')) {
      addStream(details, null, null);
    }
  },
  { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other'] },
  ['responseHeaders'],
);

// ---- タブのライフサイクル ----
browser.tabs.onUpdated.addListener(async (tabId, info) => {
  // ページ遷移したら検出結果をクリア
  if (info.status === 'loading' && info.url) {
    await load();
    if (info.url.startsWith(EXT_ORIGIN)) return;
    if (state.tabs[tabId]) {
      delete state.tabs[tabId];
      updateBadge(tabId);
      await persist();
    }
  }
});

browser.tabs.onRemoved.addListener(async (tabId) => {
  await load();
  delete state.tabs[tabId];
  delete state.recorders[tabId];
  await persist();
});

// ---- メッセージ ----
browser.runtime.onMessage.addListener((msg, sender) => {
  switch (msg?.type) {
    case 'get-streams':
      return load().then(() => state.tabs[msg.tabId] ?? []);
    case 'clear-streams':
      return load().then(() => {
        delete state.tabs[msg.tabId];
        updateBadge(msg.tabId);
        return persist();
      });
    case 'register-recorder':
      // 録画タブ自身が、自分の fetch に付けるべきヘッダを登録する
      return load().then(() => {
        state.recorders[sender.tab.id] = { referer: msg.referer ?? null, origin: msg.origin ?? null };
        return persist();
      });
    default:
      return undefined;
  }
});

// 起動時: 保存済み状態からバッジを復元
load().then(() => {
  for (const id of Object.keys(state.tabs)) updateBadge(Number(id));
});

// インストール時・更新時にアクセス権限がなければ、許可用のタブを開く
browser.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason !== 'install' && reason !== 'update') return;
  if (!(await browser.permissions.contains({ origins: ['<all_urls>'] }))) {
    browser.tabs.create({ url: browser.runtime.getURL('permissions/permissions.html') });
  }
});

// 起動時: 使われていない一時ファイルを削除 (録画中のタブはロックを持っているので消えない)
cleanupStale()
  .then((freed) => freed && console.info(`[strec] 一時ファイル ${(freed / 1e6).toFixed(1)} MB を削除しました`))
  .catch((e) => console.warn('[strec] cleanup failed', e));
