import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkQaVideo, convertQaVideo, recordingBeside, requireVideoTools } from './qa-video.mjs';

function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mono-qa-video-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withFakePath(t, dir, tools) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const [name, script] of Object.entries(tools)) {
    const file = path.join(bin, name);
    fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }
  const prevPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${prevPath ?? ''}`;
  t.after(() => { process.env.PATH = prevPath; });
  return bin;
}

test('recordingBeside maps mp4 path to cast or webm recording', () => {
  assert.equal(recordingBeside('/tmp/qa/main.mp4', 'cast'), '/tmp/qa/main.cast');
  assert.equal(recordingBeside('/tmp/qa/main.mp4', 'webm'), '/tmp/qa/main.webm');
});

test('convertQaVideo converts webm and cast to mp4, reuses identical path, and cleans up on converter error', t => {
  const dir = scratch(t);
  const log = path.join(dir, 'calls.log');
  withFakePath(t, dir, {
    agg: `echo "agg:$*" >> "${log}"\nout=""\nfor a in "$@"; do out="$a"; done\nprintf 'GIF89a' > "$out"`,
    ffmpeg: `echo "ffmpeg:$*" >> "${log}"\nout=""\nfor a in "$@"; do out="$a"; done\nif [ "$FAIL_FFMPEG" = "1" ]; then echo "encoder failed" >&2; exit 1; fi\nprintf 'MP4DATA' > "$out"`,
  });

  // 1. webm -> mp4 creates target and leaves source intact.
  const webm = path.join(dir, 'rec.webm'), mp4 = path.join(dir, 'main.mp4');
  fs.writeFileSync(webm, 'WEBM');
  assert.equal(convertQaVideo({ from: webm, to: mp4 }), mp4);
  assert.equal(fs.readFileSync(mp4, 'utf8'), 'MP4DATA');
  assert.equal(fs.existsSync(webm), true);

  // 2. Identical from/to reuses existing file without running ffmpeg.
  const beforeLog = fs.readFileSync(log, 'utf8');
  assert.equal(convertQaVideo({ from: mp4, to: mp4 }), mp4);
  assert.equal(fs.readFileSync(log, 'utf8'), beforeLog);

  // 3. cast -> agg -> ffmpeg -> mp4 cleans up intermediate gif and part files.
  const cast = path.join(dir, 'term.cast'), castMp4 = path.join(dir, 'term.mp4');
  fs.writeFileSync(cast, '{"version":2}\n');
  assert.equal(convertQaVideo({ from: cast, to: castMp4 }), castMp4);
  assert.equal(fs.readFileSync(castMp4, 'utf8'), 'MP4DATA');
  assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.gif') || name.endsWith('.part')), false);

  // 4. Converter failure moves prior mp4 aside to .old, leaves no corrupt output mp4, keeps source, cleans temp files.
  const prevFail = process.env.FAIL_FFMPEG;
  process.env.FAIL_FFMPEG = '1';
  t.after(() => { if (prevFail === undefined) delete process.env.FAIL_FFMPEG; else process.env.FAIL_FFMPEG = prevFail; });
  assert.throws(() => convertQaVideo({ from: cast, to: castMp4 }), /видео не переведено в MP4, ffmpeg: encoder failed/);
  assert.equal(fs.existsSync(castMp4), false);
  assert.equal(fs.existsSync(`${castMp4}.old`), true);
  assert.equal(fs.existsSync(cast), true);
  assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.gif') || name.endsWith('.part')), false);
});

test('checkQaVideo accepts valid mp4 and rejects wrong container, truncated frames, and decode failure', t => {
  const dir = scratch(t);
  const video = path.join(dir, 'sample.mp4');
  fs.writeFileSync(video, 'fake-mp4');
  withFakePath(t, dir, {
    ffprobe: `case "$PROBE_MODE" in
      bad-format) echo '{"streams":[{"nb_frames":"10","nb_read_packets":"10"}],"format":{"format_name":"matroska,webm"}}';;
      truncated) echo '{"streams":[{"nb_frames":"10","nb_read_packets":"7"}],"format":{"format_name":"mov,mp4,m4a"}}';;
      empty) echo '{"streams":[{"nb_frames":"0","nb_read_packets":"0"}],"format":{"format_name":"mov,mp4,m4a"}}';;
      fail) echo "invalid data" >&2; exit 1;;
      *) echo '{"streams":[{"nb_frames":"12","nb_read_packets":"12"}],"format":{"format_name":"mov,mp4,m4a"}}';;
    esac`,
    ffmpeg: `if [ "$DECODE_FAIL" = "1" ]; then echo "corrupt stream" >&2; exit 1; fi\nexit 0`,
  });
  const setEnv = (probe, decode = '0') => { process.env.PROBE_MODE = probe; process.env.DECODE_FAIL = decode; };
  t.after(() => { delete process.env.PROBE_MODE; delete process.env.DECODE_FAIL; });

  setEnv('ok', '0');
  assert.doesNotThrow(() => checkQaVideo(video));

  setEnv('bad-format', '0');
  assert.throws(() => checkQaVideo(video), /главное видео не MP4/);

  setEnv('truncated', '0');
  assert.throws(() => checkQaVideo(video), /нет изображения или оно обрезано/);

  setEnv('empty', '0');
  assert.throws(() => checkQaVideo(video), /нет изображения или оно обрезано/);

  setEnv('fail', '0');
  assert.throws(() => checkQaVideo(video), /главное видео не читается, ffprobe/);

  setEnv('ok', '1');
  assert.throws(() => checkQaVideo(video), /главное видео не читается, ffmpeg/);
});

test('requireVideoTools passes when tools are available and names missing brew packages otherwise', t => {
  const dir = scratch(t);
  const bin = withFakePath(t, dir, {
    agg: 'exit 0',
    ffmpeg: 'exit 0',
    ffprobe: 'exit 0',
  });
  assert.doesNotThrow(() => requireVideoTools('cast'));
  assert.doesNotThrow(() => requireVideoTools('webm'));
  assert.doesNotThrow(() => requireVideoTools('mp4'));

  // Missing agg -> clear brew install hint.
  const prevPath = process.env.PATH;
  process.env.PATH = bin;
  fs.unlinkSync(path.join(bin, 'agg'));
  assert.throws(() => requireVideoTools('cast'), /brew install agg/);
  process.env.PATH = prevPath;
});
