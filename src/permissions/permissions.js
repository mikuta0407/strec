// ポップアップから permissions.request() を呼ぶと、確認ダイアログの表示でポップアップが閉じてしまい
// 結果を扱えないので、権限の要求はこのタブで行う。
const ALL = { origins: ['<all_urls>'] };
const $ = (id) => document.getElementById(id);

async function render() {
  const granted = await browser.permissions.contains(ALL);
  $('grant').hidden = granted;
  $('result').className = granted ? 'ok' : '';
  $('result').textContent = granted
    ? '✓ 許可されています。動画のページを再読み込みすると検出されるようになります。このタブは閉じてかまいません。'
    : '';
}

$('grant').onclick = async () => {
  try {
    // ユーザー操作の直後に同期的に呼ぶ必要がある (await を挟まない)
    const ok = await browser.permissions.request(ALL);
    if (!ok) $('result').textContent = '許可されませんでした。';
  } catch (e) {
    $('result').textContent = `エラー: ${e.message}`;
  }
  render();
};

// about:addons で切り替えた場合にも追従する
browser.permissions.onAdded.addListener(render);
browser.permissions.onRemoved.addListener(render);
render();
