// キャプチャモード: <video> を MediaRecorder で実時間録画する
// scripting.executeScript で各フレームに注入され、globalThis.__strec 経由で list / start / stop が呼ばれる。
//
// 録画データはページ側に溜めず、1 秒ごとのチャンクを runtime.Port で録画タブへ送る。
// 録画タブがディスク (OPFS) に書き出し、停止時に保存する。

(() => {
  if (globalThis.__strec) return;

  const sessions = new Map(); // video -> session

  const pickMime = () =>
    [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ].find((t) => MediaRecorder.isTypeSupported(t)) ?? '';

  const videos = () =>
    [...document.querySelectorAll('video')].filter((v) => v.readyState > 0 || v.videoWidth > 0);

  const fmtTime = (s) => {
    s = Math.floor(s);
    const h = Math.floor(s / 3600);
    const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${m}:${ss}` : `${m}:${ss}`;
  };
  const fmtSize = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${(n / 1e6).toFixed(1)} MB`);

  // ---- 録画中インジケータ (Shadow DOM でページの CSS から隔離) ----
  let host = null;
  let panel = null;
  function ensurePanel() {
    if (host?.isConnected) return;
    host = document.createElement('strec-capture-indicator');
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .wrap { position: fixed; top: 12px; right: 12px; z-index: 2147483647;
          display: flex; flex-direction: column; gap: 6px; font: 13px/1.4 system-ui, sans-serif; }
        .row { display: flex; align-items: center; gap: 8px; background: rgba(20,20,20,.88);
          color: #fff; padding: 6px 8px 6px 10px; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,.4); }
        .dot { width: 10px; height: 10px; border-radius: 50%; background: #ff3b30; animation: b 1s infinite; }
        @keyframes b { 50% { opacity: .3; } }
        button { all: unset; cursor: pointer; background: #ff3b30; color: #fff; border-radius: 5px;
          padding: 2px 10px; font-weight: 600; }
        button:hover { background: #d62d23; }
        .t { font-variant-numeric: tabular-nums; }
      </style>
      <div class="wrap"></div>`;
    panel = root.querySelector('.wrap');
    document.documentElement.appendChild(host);
  }
  function renderPanel() {
    if (!sessions.size) {
      host?.remove();
      host = null;
      return;
    }
    ensurePanel();
    panel.replaceChildren(
      ...[...sessions.values()].map((s) => {
        const row = document.createElement('div');
        row.className = 'row';
        const dot = document.createElement('span');
        dot.className = 'dot';
        const t = document.createElement('span');
        t.className = 't';
        t.textContent = `REC ${fmtTime((Date.now() - s.started) / 1000)}  ${fmtSize(s.bytes)}`;
        const b = document.createElement('button');
        b.textContent = '停止して保存';
        b.onclick = () => stop(s.video);
        row.append(dot, t, b);
        return row;
      }),
    );
  }
  let ticker = null;

  /**
   * @param {number} index
   * @param {{port: string, autoplay?: boolean, videoBitsPerSecond?: number}} opt
   *   port: 録画タブが待ち受けている runtime.Port の名前
   */
  function start(index, opt) {
    const video = videos()[index];
    if (!video) throw new Error('動画が見つかりません');
    if (sessions.has(video)) throw new Error('この動画は既に録画中です');

    let stream;
    try {
      // Firefox は captureStream 未対応のバージョンがあるため mozCaptureStream にフォールバック
      stream = video.captureStream ? video.captureStream() : video.mozCaptureStream();
    } catch (e) {
      throw new Error(
        `この動画はキャプチャできません (${e.name})。別オリジンの動画や DRM 保護された動画は録画できません`,
      );
    }

    // mozCaptureStream は元の音声出力をミュートするので、AudioContext で鳴らし直す
    let audioCtx = null;
    if (!video.captureStream && stream.getAudioTracks().length) {
      try {
        audioCtx = new AudioContext();
        audioCtx.createMediaStreamSource(stream).connect(audioCtx.destination);
      } catch {
        audioCtx = null;
      }
    }

    const mimeType = pickMime();
    const rec = new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: opt.videoBitsPerSecond ?? 8_000_000,
      audioBitsPerSecond: 192_000,
    });
    const port = browser.runtime.connect({ name: opt.port });
    const s = {
      video,
      rec,
      audioCtx,
      port,
      portOpen: true,
      sending: Promise.resolve(),
      bytes: 0,
      started: Date.now(),
      mimeType: rec.mimeType || mimeType || 'video/webm',
      onEnded: () => stop(video),
    };
    // 録画タブが閉じられたら録画をやめる
    port.onDisconnect.addListener(() => {
      s.portOpen = false;
      stop(video);
    });
    port.onMessage.addListener((m) => {
      if (m?.type === 'stop') stop(video);
    });
    port.postMessage({ type: 'begin', mimeType: s.mimeType, width: video.videoWidth, height: video.videoHeight });
    rec.ondataavailable = (e) => {
      if (!e.data.size) return;
      s.bytes += e.data.size;
      const blob = e.data;
      // 順序を保って送る (ArrayBuffer にして送るので Blob の扱いに依存しない)
      s.sending = s.sending.then(async () => {
        if (!s.portOpen) return;
        const buf = await blob.arrayBuffer();
        try {
          s.port.postMessage({ type: 'chunk', data: buf });
        } catch {
          s.portOpen = false;
        }
      });
    };
    rec.onstop = () => finish(s);
    rec.onerror = (e) => {
      console.error('[strec] MediaRecorder error', e.error);
      stop(video);
    };
    video.addEventListener('ended', s.onEnded);
    // トラックが増減した (広告切り替え等) 場合は MediaRecorder が止まることがある
    rec.start(1000);
    sessions.set(video, s);

    ticker ??= setInterval(renderPanel, 1000);
    renderPanel();
    if (video.paused && opt.autoplay !== false) video.play().catch(() => {});
    return info(video, index);
  }

  function stop(video) {
    const s = sessions.get(video);
    if (!s) return false;
    if (s.rec.state !== 'inactive') s.rec.stop();
    else finish(s);
    return true;
  }

  async function finish(s) {
    if (s.finished) return;
    s.finished = true;
    sessions.delete(s.video);
    s.video.removeEventListener('ended', s.onEnded);
    s.audioCtx?.close().catch(() => {});
    if (!sessions.size) {
      clearInterval(ticker);
      ticker = null;
    }
    renderPanel();
    // 最後のチャンクを送り終えてから終了を通知する
    await s.sending;
    if (s.portOpen) {
      s.port.postMessage({ type: 'end', durationMs: Date.now() - s.started });
      s.port.disconnect();
    }
  }

  function info(v, index) {
    const s = sessions.get(v);
    return {
      index,
      width: v.videoWidth,
      height: v.videoHeight,
      duration: Number.isFinite(v.duration) ? v.duration : null,
      currentTime: v.currentTime,
      paused: v.paused,
      src: v.currentSrc || v.src || '',
      recording: !!s,
      elapsed: s ? (Date.now() - s.started) / 1000 : 0,
      bytes: s?.bytes ?? 0,
    };
  }

  globalThis.__strec = {
    list: () => videos().map((v, i) => info(v, i)),
    start,
    stop: (index) => stop(videos()[index]),
    stopAll: () => [...sessions.keys()].forEach(stop),
  };

  // ページを離れるときは録画中のものを保存する
  window.addEventListener('pagehide', () => globalThis.__strec.stopAll());
})();
