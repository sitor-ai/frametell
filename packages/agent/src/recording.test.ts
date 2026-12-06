import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Director } from './director.js';
import type { AgentRuntime } from './runtime/types.js';

const SRT = '1\n00:00:00,000 --> 00:00:01,000\n第一句话。\n\n2\n00:00:01,500 --> 00:00:02,500\n第二句话。\n\n3\n00:00:03,000 --> 00:00:04,200\n第三句话！\n';
const script = (lines: string[][]) => `SCRIPT = { META: { lang: 'zh' }, PAGES: ${JSON.stringify(lines.map((cues, i) => ({ id: `p0${i + 1}`, cues })))} };`;

/** a film whose materials are a recording and its subtitles; the planner's n-th reply writes `writes(n)` as script.js */
function film(writes: (n: number) => string[][], files: Record<string, string> = { 'take.srt': SRT, 'take.mp3': 'ID3' }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-recorded-'));
  fs.mkdirSync(path.join(dir, 'materials'));
  for (const [n, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, 'materials', n), data);
  fs.writeFileSync(path.join(dir, 'storyboard.json'), JSON.stringify({ title: 'T', pages: ['p01', 'p02'].map((id) => ({ id, section: id, say: '…', beats: [] })) }));
  const sent: string[] = [];
  const runtime: AgentRuntime = { id: 'pi', model: { provider: 'x', id: 'x' }, open: async () => ({ ref: 'r', close: async () => {}, send: async (i) => {
    sent.push(i.text);
    fs.writeFileSync(path.join(dir, 'script.js'), script(writes(sent.length)));
    return { text: 'ok', stopReason: 'done', usage: {} } as never;
  } }) };
  const brief = { durationSec: 180, lang: 'zh' as const, replyLang: 'zh' as const, voice: 'volcengine' as const };
  const d = new Director({ dir, style: 'chalkboard', brief, runtime });
  Object.assign(d.project, { scriptCheck: async () => ({ code: 0, out: 'ok', err: '' }), timeline: async () => ({ pages: [{ id: 'p01' }, { id: 'p02' }] }), commit: async () => undefined });
  Object.assign(d as object, { serverMeta: () => {} });
  return { d, dir, sent, brief: () => (d as unknown as { o: { brief: typeof brief } }).o.brief };
}

test('a recording with its subtitles sets the film\'s length and drops the voice service\'s writing rules', () => {
  const { brief } = film(() => []);
  assert.equal(brief().durationSec, 5);
  assert.equal(brief().voice, undefined);
  // subtitles alone are a script to read, not a narration: the film keeps its voice and its length
  assert.equal(film(() => [], { 'take.srt': SRT }).brief().durationSec, 180);
  // two sounds and none named like the subtitles: which one is the narration is not guessed
  assert.equal(film(() => [], { 'take.srt': SRT, 'a.mp3': 'x', 'b.wav': 'x' }).brief().durationSec, 180);
  assert.equal(film(() => [], { 'take.srt': SRT, 'take.wav': 'x', 'music.mp3': 'x' }).brief().durationSec, 5);
});

test('the narration of a recorded film must say the recording\'s words: a line that strays is sent back, saying where', async () => {
  const good = [['第一句话。', '第二句话。'], ['第三句话！']];
  const { d, sent } = film((n) => (n === 1 ? [['第一句话。', '第二句。'], ['第三句话！']] : good));
  await d.script();
  assert.match(sent[0], /user's own recording/);
  assert.equal(sent.length, 2);
  assert.match(sent[1], /does not say what the user's recording says: between p01 line 2 「第二句。」 and p02 line 1/);
});

test('a narration that never matches the recording stops the film, in words', async () => {
  const { d, sent } = film(() => [['第一句话。'], ['别的话。']]);
  const error = await d.script().then(() => undefined, (e: Error) => e.message);
  assert.equal(sent.length, 3);
  assert.match(error ?? '', /口播和你的录音对不上/);
});
