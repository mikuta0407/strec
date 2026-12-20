// HLS プレイリスト (RFC 8216) の最小限のパーサー

/** 属性リスト (KEY=VALUE,KEY="VALUE") をパースする */
export function parseAttributes(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    attrs[m[1]] = v;
  }
  return attrs;
}

/** "length@offset" 形式の BYTERANGE をパース。offset 省略時は prevEnd を使う */
function parseByteRange(str, prevEnd) {
  const [len, off] = str.split('@');
  const length = parseInt(len, 10);
  const offset = off !== undefined ? parseInt(off, 10) : prevEnd ?? 0;
  return { offset, length };
}

function resolve(uri, base) {
  return new URL(uri, base).href;
}

/**
 * @param {string} text プレイリスト本文
 * @param {string} baseUrl プレイリストの URL (相対 URI 解決用)
 * @returns {{type:'master', variants:Array, media:Array} | {type:'media', ...}}
 */
export function parsePlaylist(text, baseUrl) {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines[0] !== '#EXTM3U') throw new Error('m3u8 ではありません (#EXTM3U がない)');

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    return parseMaster(lines, baseUrl);
  }
  return parseMedia(lines, baseUrl);
}

function parseMaster(lines, baseUrl) {
  const variants = [];
  const media = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      // 次の URI 行を探す
      let j = i + 1;
      while (j < lines.length && lines[j].startsWith('#')) j++;
      if (j >= lines.length) break;
      variants.push({
        url: resolve(lines[j], baseUrl),
        bandwidth: parseInt(attrs.BANDWIDTH ?? '0', 10),
        resolution: attrs.RESOLUTION ?? null,
        codecs: attrs.CODECS ?? null,
        frameRate: attrs['FRAME-RATE'] ? parseFloat(attrs['FRAME-RATE']) : null,
        audio: attrs.AUDIO ?? null,
      });
      i = j;
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      media.push({
        type: a.TYPE,
        groupId: a['GROUP-ID'],
        name: a.NAME ?? '',
        language: a.LANGUAGE ?? null,
        default: a.DEFAULT === 'YES',
        autoselect: a.AUTOSELECT === 'YES',
        url: a.URI ? resolve(a.URI, baseUrl) : null,
      });
    }
  }
  // 帯域の大きい順
  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  return { type: 'master', variants, media };
}

function parseMedia(lines, baseUrl) {
  const pl = {
    type: 'media',
    targetDuration: 0,
    mediaSequence: 0,
    endList: false,
    playlistType: null,
    segments: [],
  };
  let key = null; // 現在有効な EXT-X-KEY
  let map = null; // 現在有効な EXT-X-MAP
  let duration = 0;
  let byteRange = null;
  let discontinuity = false;
  let lastRangeEnd = null;
  let lastRangeUrl = null;
  let seq = 0;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      pl.targetDuration = parseFloat(line.split(':')[1]);
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      pl.mediaSequence = parseInt(line.split(':')[1], 10);
      seq = pl.mediaSequence;
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      pl.playlistType = line.split(':')[1];
    } else if (line === '#EXT-X-ENDLIST') {
      pl.endList = true;
    } else if (line.startsWith('#EXTINF:')) {
      duration = parseFloat(line.slice(8));
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      byteRange = line.slice(17);
    } else if (line === '#EXT-X-DISCONTINUITY') {
      discontinuity = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttributes(line.slice(11));
      if (!a.METHOD || a.METHOD === 'NONE') {
        key = null;
      } else {
        key = {
          method: a.METHOD,
          url: a.URI ? resolve(a.URI, baseUrl) : null,
          iv: a.IV ?? null,
          keyFormat: a.KEYFORMAT ?? 'identity',
        };
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttributes(line.slice(11));
      map = {
        url: resolve(a.URI, baseUrl),
        range: a.BYTERANGE ? parseByteRange(a.BYTERANGE, 0) : null,
      };
    } else if (!line.startsWith('#')) {
      const url = resolve(line, baseUrl);
      let range = null;
      if (byteRange) {
        range = parseByteRange(byteRange, lastRangeUrl === url ? lastRangeEnd : 0);
        lastRangeEnd = range.offset + range.length;
        lastRangeUrl = url;
      }
      pl.segments.push({ url, duration, sequence: seq, key, map, range, discontinuity });
      seq++;
      duration = 0;
      byteRange = null;
      discontinuity = false;
    }
  }
  return pl;
}

/** key.iv (0x...) または sequence number から 16 バイトの IV を作る */
export function ivFor(segment) {
  const iv = new Uint8Array(16);
  if (segment.key?.iv) {
    const hex = segment.key.iv.replace(/^0x/i, '').padStart(32, '0');
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else {
    // RFC 8216 5.2: IV 省略時は media sequence number を 128bit big-endian で
    let n = BigInt(segment.sequence);
    for (let i = 15; i >= 0 && n > 0n; i--) {
      iv[i] = Number(n & 0xffn);
      n >>= 8n;
    }
  }
  return iv;
}
