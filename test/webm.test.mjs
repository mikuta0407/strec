// MediaRecorder 風 (Segment サイズ不明・Duration なし) の WebM に Duration を書き込めるか
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { patchWebmDuration } from '../src/lib/webm.js';

let has = true;
try {
  execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
} catch {
  has = false;
}

test('WebM に Duration を追加', { skip: !has && 'ffmpeg がありません' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'strec-webm-'));
  try {
    const src = join(dir, 'live.webm');
    // -live 1: Segment サイズ不明、Cues・Duration なし (MediaRecorder の出力に近い)
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=15',
      '-f', 'lavfi', '-i', 'sine', '-t', '5', '-c:v', 'libvpx', '-c:a', 'libopus',
      '-live', '1', '-f', 'webm', src,
    ]);
    const dur = () => {
      try {
        return execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', join(dir, 'out.webm')]).toString().trim();
      } catch {
        return '';
      }
    };
    const data = new Uint8Array(readFileSync(src));
    const patched = patchWebmDuration(data.subarray(0, 4096), 5000);
    assert.ok(patched, 'patch できる');
    writeFileSync(join(dir, 'out.webm'), Buffer.concat([patched, data.subarray(4096)]));
    assert.ok(Math.abs(parseFloat(dur()) - 5) < 0.1, `duration=${dur()}`);
    // 2 回目は既に Duration があるので何もしない
    assert.equal(patchWebmDuration(patched, 5000), null);
    execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', join(dir, 'out.webm'), '-f', 'null', '-']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Firefox 形式 (Duration = 0) を上書き', () => {
  // EBML ヘッダ + Segment(不明サイズ) + 空の SeekHead + Info{TimecodeScale, Duration=0}
  const head = Uint8Array.from([
    0x1a, 0x45, 0xdf, 0xa3, 0x84, 0x42, 0x82, 0x81, 0x77, // EBML (DocType 省略の簡易版)
    0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0x11, 0x4d, 0x9b, 0x74, 0x80,
    0x15, 0x49, 0xa9, 0x66, 0x8f,
    0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40,
    0x44, 0x89, 0x88, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  const out = patchWebmDuration(head, 12345);
  assert.ok(out);
  assert.equal(out.length, head.length);
  assert.equal(new DataView(out.buffer).getFloat64(out.length - 8), 12345);
  assert.equal(patchWebmDuration(out, 1), null, '正の Duration は書き換えない');
});
