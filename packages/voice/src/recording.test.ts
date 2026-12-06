import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FFMPEG } from '@frametell/engine/tools/bins.mjs';
import { charTimes, pageTake, parseSubtitles, recordingMismatch } from './recording.js';
import { directChild, narrate, type ProjectFiles } from './narrate.js';

const SRT = `1
00:00:00,000 --> 00:00:01,000
第一句话。

2
00:00:01,500 --> 00:00:02,500
<i>第二句话</i>

3
00:00:03,000 --> 00:00:04,000
第三句话！
`;

test('SRT and WebVTT are read as timed lines: tags, cue settings and empty lines dropped', () => {
  assert.deepEqual(parseSubtitles(SRT).map((l) => [l.start, l.end, l.text]), [[0, 1, '第一句话。'], [1.5, 2.5, '第二句话'], [3, 4, '第三句话！']]);
  const vtt = 'WEBVTT\r\n\r\n00:01.200 --> 00:02.000 align:start\r\nHello <b>there</b>\r\n\r\nNOTE a comment\r\n\r\n1:00:00.5 --> 1:00:01.0\r\nlater\r\n';
  assert.deepEqual(parseSubtitles(vtt).map((l) => [l.start, l.end, l.text]), [[1.2, 2, 'Hello there'], [3600.5, 3601, 'later']]);
});

test('the script must say the subtitles\' words in order; punctuation, spaces and case aside, anything else is pointed at', () => {
  const lines = parseSubtitles(SRT);
  assert.equal(recordingMismatch([{ id: 'p01', lines: ['第一句话，第二', '句话'] }, { id: 'p02', lines: ['第三句话'] }], lines), undefined);
  assert.match(recordingMismatch([{ id: 'p01', lines: ['第一句话', '第二句'] }, { id: 'p02', lines: ['第三句话'] }], lines)!, /between p01 line 2 「第二句」 and p02 line 1 「第三句话」: the script says 「第三句话」 where the recording says/);
  assert.match(recordingMismatch([{ id: 'p01', lines: ['第一句话'] }], lines)!, /script ends before the recording/);
  assert.match(recordingMismatch([{ id: 'p01', lines: ['第一句话第二句话第三句话再来'] }], lines)!, /past the end/);
  assert.equal(recordingMismatch([{ id: 'p01', lines: ['Hello, THERE!'] }], parseSubtitles('1\n00:00:00,000 --> 00:00:01,000\nhello there')), undefined);
});

test('a page is cut from its span of the recording, reaching halfway into the silence on either side', () => {
  const t = charTimes(parseSubtitles(SRT));
  assert.equal(t.length, 12);
  const mid = pageTake(t, 4, 8);
  assert.equal(mid.start, 1.25);
  assert.equal(mid.end, 2.75);
  assert.equal(mid.words[0].startTime, 0.25);
  const last = pageTake(t, 8, 12);
  assert.equal(last.end, 4.4);
});

const files: ProjectFiles = {
  write: (dir, rel, data) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), data); },
  read: (dir, rel) => fs.readFileSync(path.join(dir, rel)),
};

test('a recorded film is narrated from the recording: no voice service, each line timed by its subtitle', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-recording-'));
  try {
    fs.mkdirSync(path.join(dir, 'materials'));
    // sound where the subtitles say a line is spoken, silence between them
    execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4.5', '-af',
      "volume=enable='between(t,1,1.5)+between(t,2.5,3)+gte(t,4)':volume=0", '-ar', '24000', '-ac', '1', path.join(dir, 'materials', 'take.wav')]);
    fs.writeFileSync(path.join(dir, 'materials', 'take.srt'), SRT);
    fs.writeFileSync(path.join(dir, 'script.js'), `SCRIPT = { META: { lang: 'zh', voice: { speaker: 'recording' } }, PAGES: [
  { id: 'p01', cues: ['第一句话。', '第二句话。'] }, { id: 'p02', cues: ['第三句话！'] }] };`);
    const r = await narrate(dir, { recording: { audio: 'materials/take.wav', subtitles: 'materials/take.srt' }, child: directChild, files });
    assert.equal(r.synthesized, 2);
    const voice = fs.readFileSync(path.join(dir, 'voice.js'), 'utf8');
    const v = JSON.parse(voice.slice(voice.indexOf('{'), voice.lastIndexOf('}') + 1));
    assert.equal(v.provider, 'recording');
    assert.equal(v.pages.length, 2);
    const [a, b] = v.pages[0];
    // the first page holds the first two lines with the pause between them kept short: about 1 s of speech each
    assert.ok(a.d > 0.9 && a.d < 1.4, `first line ${a.d}s`);
    assert.ok(b.d > 0.9 && b.d < 1.5, `second line ${b.d}s`);
    assert.equal(a.k.length, Array.from('第一句话。').length);
    assert.ok(r.duration > 3 && r.duration < 9, `film ${r.duration}s`);   // with the engine's pauses between pages
    // the same recording again: cut from the takes already made
    assert.equal((await narrate(dir, { recording: { audio: 'materials/take.wav', subtitles: 'materials/take.srt' }, child: directChild, files })).synthesized, 0);
    // a script that strays from the recording is refused, saying where
    fs.writeFileSync(path.join(dir, 'script.js'), `SCRIPT = { META: { lang: 'zh' }, PAGES: [{ id: 'p01', cues: ['第一句话。', '另一句。'] }] };`);
    await assert.rejects(narrate(dir, { recording: { audio: 'materials/take.wav', subtitles: 'materials/take.srt' }, child: directChild, files }), /p01 line 2/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
