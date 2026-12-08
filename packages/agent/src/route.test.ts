import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Director } from './director.js';
import { cleanCredits, creditsToFinish, routeAsk } from './prompts.js';
import { cleanRoute, readMessage } from './intent.js';
import { decisionAnswers, decisionBody } from './decide.js';
import type { AgentRuntime } from './runtime/types.js';
import type { StudioEvent } from './events.js';

type Seen = { runtime: string; name: string; text: string; tools?: string; answers?: string[]; thinking?: string; maxTurns?: number };
/** a model that answers every session with `answer` as JSON text (or throws it); `seen` keeps who was asked what */
function model(id: string, answer: unknown, seen: Seen[]): AgentRuntime {
  return {
    id: 'pi', model: { provider: 'x', id },
    async open(s) {
      return { ref: s.name, close: async () => {}, send: async ({ text, thinking }: { text: string; thinking?: string }) => {
        seen.push({ runtime: id, name: s.name, text, tools: s.tools, answers: s.answers?.map((a) => a.name), thinking, maxTurns: s.maxTurns });
        if (answer instanceof Error) throw answer;
        return { ok: true, text: answer === undefined ? 'no idea' : JSON.stringify(answer), stopReason: 'done', usage: {}, answers: [] } as never;
      } };
    },
  };
}

function film(answer: unknown, o: { reply?: boolean } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-route-'));
  const seen: Seen[] = [], events: StudioEvent[] = [];
  const d = new Director({ dir, style: 'whiteboard', brief: { durationSec: 120, lang: 'en', replyLang: 'en' }, runtime: model('director', answer, seen), reviewer: { runtime: model('reviewer', answer, seen) }, ...(o.reply ? { reply: { runtime: model('reply', answer, seen) } } : {}), emit: (e) => events.push(e) });
  const sb = { title: 'T', summary: 'S', pages: [{ id: 'p01' }, { id: 'p02' }, { id: 'p03' }] };
  Object.assign(d.project, { storyboard: () => sb, timeline: async () => ({ duration: 90, pages: [] }) });
  const state = (d as unknown as { state: { stage: string; firstPage?: string; pages: Record<string, { status: string }>; notes?: string[] } }).state;
  state.stage = 'pages'; state.pages = { p01: { status: 'ok' } as never, p02: { status: 'drawing' } as never };
  return { d, seen, events, state };
}

const credits = { available: 500, spent: 120, perMinute: 150, exportQuote: 9 };

test('a question gets the reply and is not noted; the reader is one tool-less turn on the reviewer model, thinking off', async () => {
  const f = film({ kind: 'question', reply: 'About 114 more credits; you have 500.' });
  const r = await f.d.route('how many credits do I need to finish the vdieo', credits);
  assert.deepEqual(r, { kind: 'question', reply: 'About 114 more credits; you have 500.' });
  assert.equal(f.seen.length, 1);
  assert.deepEqual({ ...f.seen[0], text: undefined }, { runtime: 'reviewer', name: 'route', text: undefined, tools: 'none', answers: undefined, thinking: 'off', maxTurns: 1 });
  // what it knows: the narration's length, the pages, and the credits still needed, worked out in code
  // (90 s at 150 a minute is 225, less 120 spent, plus the export's 9)
  assert.match(f.seen[0].text, /how many credits do I need/);
  assert.match(f.seen[0].text, /Pages drawn: 1 of 3/);
  assert.match(f.seen[0].text, /1\.5 min \(the narration as written\)/);
  assert.match(f.seen[0].text, /about 114 \(worked out/);
  assert.match(f.seen[0].text, /has enough/);
  assert.match(f.seen[0].text, /"kind": "change" \| "question" \| "both", "reply"/);
  assert.equal(f.state.notes, undefined, 'routing notes nothing itself');
  // its words are not shown as the agent's; only its turn is counted
  assert.ok(!f.events.some((e) => e.type === 'agent' && e.session === 'route' && e.event.type !== 'turn'));
});

test('a reply model, when the film has one, reads the message instead of the reviewer', async () => {
  const f = film({ kind: 'question', reply: 'Soon.' }, { reply: true });
  assert.deepEqual(await f.d.route('how long?'), { kind: 'question', reply: 'Soon.' });
  assert.deepEqual(f.seen.map((s) => s.runtime), ['reply']);
});

test('both: a change with a question is answered and taken as a change', async () => {
  const f = film({ kind: 'both', reply: 'Sure, and it will take about two more minutes.' });
  assert.deepEqual(await f.d.route('make it blue, and how long is left?'), { kind: 'both', reply: 'Sure, and it will take about two more minutes.' });
});

test('a change, a failed turn, no JSON, an unknown kind, or a question with nothing to say back are all read as a change', async () => {
  for (const answer of [{ kind: 'change', reply: '' }, new Error('model down'), undefined, { kind: 'joke', reply: 'ha' }, { kind: 'question', reply: '  ' }]) {
    const f = film(answer);
    assert.deepEqual(await f.d.route('thicker lines please', credits), { kind: 'change' });
  }
});

test('a go-ahead is only one while the film waits for the user', async () => {
  const f = film({ kind: 'go', reply: '' });
  assert.deepEqual(await f.d.route('continue'), { kind: 'change' });
  f.state.firstPage = 'waiting';
  assert.deepEqual(await f.d.route('continue'), { kind: 'go' });
  assert.match(f.seen[1].text, /first page is drawn alone/);
  // at the storyboard too
  const s = film({ kind: 'go', reply: '' });
  s.state.stage = 'approval';
  assert.deepEqual(await s.d.route('looks good'), { kind: 'go' });
  assert.match(s.seen[0].text, /the storyboard is ready for them to read/);
});

test('the credits still needed: minutes at the rate, less what was spent, plus the export; never below the export', () => {
  assert.deepEqual(creditsToFinish(90, credits), { needed: 114, covered: true });
  assert.deepEqual(creditsToFinish(61, { available: 100, spent: 0, perMinute: 150 }), { needed: 153, covered: false });
  // spent past the quote: only the export is left
  assert.deepEqual(creditsToFinish(60, { available: 10, spent: 400, perMinute: 150, exportQuote: 9 }), { needed: 9, covered: true });
  assert.equal(creditsToFinish(undefined, credits), undefined);
  assert.equal(creditsToFinish(0, credits), undefined);
});

test('credit facts from the wire are kept only when their numbers are numbers', () => {
  assert.deepEqual(cleanCredits({ available: 5, spent: 1, perMinute: 150, exportQuote: 2, x: 'y' }), { available: 5, spent: 1, perMinute: 150, exportQuote: 2 });
  assert.deepEqual(cleanCredits({ available: 5, spent: 1, perMinute: 150, exportQuote: '2' }), { available: 5, spent: 1, perMinute: 150 });
  assert.equal(cleanCredits({ available: '5', spent: 1, perMinute: 150 }), undefined);
  assert.equal(cleanCredits(null), undefined);
  assert.equal(cleanCredits(undefined), undefined);
});

test('without credits the router is told the money spent, and nothing about credits; a short account is said', () => {
  const open = routeAsk('how much has this cost?', { stage: 'pages', pagesDone: 2, cost: { amount: 0.4321, currency: 'USD' } });
  assert.match(open, /Spent on the model so far: 0\.43 USD/);
  assert.doesNotMatch(open, /credits/i);
  const short = routeAsk('enough?', { stage: 'pages', pagesDone: 0, durationSec: 120 }, { available: 100, spent: 0, perMinute: 150 });
  assert.match(short, /about 300 .*is 200 short/);
  assert.doesNotMatch(short, /Spent on the model/);
  const unknown = routeAsk('enough?', { stage: 'storyboard', pagesDone: 0 }, { available: 100, spent: 0, perMinute: 150 });
  assert.match(unknown, /can't be worked out yet/);
});

/** the same film with a decision model that answers `choice` at `p` (the director's `decide`) */
function decided(choice: string, p: number, answer: unknown = { kind: 'question', reply: 'About 3 minutes.' }) {
  const f = film(answer), asked: unknown[] = [];
  (f.d as unknown as { o: { decide: unknown } }).o.decide = { ask: async (state: unknown) => { asked.push(state); return { q: { type: 'choice', choice, probabilities: { [choice]: p } } }; } };
  return { ...f, asked };
}

test('a change or a go-ahead the decision model is sure of opens no session; a sure question only has its reply written', async () => {
  const change = decided('change', 0.97);
  assert.deepEqual(await change.d.route('make the background dark blue'), { kind: 'change' });
  assert.equal(change.seen.length, 0);
  assert.deepEqual(change.asked, [{ message: 'make the background dark blue', filmWaitingForTheUser: false }]);
  // a go-ahead only counts while the film waits for the user
  const go = decided('go', 0.99);
  go.state.firstPage = 'waiting';
  assert.deepEqual(await go.d.route('continue'), { kind: 'go' });
  assert.equal(go.seen.length, 0);
  // sure of a question: the model is asked for the reply alone, and its own idea of the kind is not taken
  const q = decided('question', 0.99, { kind: 'change', reply: 'About 3 minutes.' });
  assert.deepEqual(await q.d.route('how long will it take?'), { kind: 'question', reply: 'About 3 minutes.' });
  assert.equal(q.seen.length, 1);
  assert.match(q.seen[0].text, /needs an answer and changes nothing.*\{"reply": "\.\.\."\}/s);
  // sure of a question, and no reply written: the user is told so, and nothing is changed
  const none = decided('question', 0.95, new Error('down'));
  assert.deepEqual(await none.d.route('thanks!'), { kind: 'question', reply: "I couldn't write an answer just now. Please ask again in a moment." });
  // sure of a both: the reply notes the change; without one it is still a change
  const both = decided('both', 0.9, { reply: 'Noted; about 3 minutes.' });
  assert.deepEqual(await both.d.route('make it blue, how long?'), { kind: 'both', reply: 'Noted; about 3 minutes.' });
  assert.match(both.seen[0].text, /noted \(not that it is done/);
  assert.deepEqual(await decided('both', 0.9, new Error('down')).d.route('make it blue, how long?'), { kind: 'change' });
  // not sure: the model reads it whole
  const unsure = decided('change', 0.7);
  assert.deepEqual(await unsure.d.route('how long will it take?'), { kind: 'question', reply: 'About 3 minutes.' });
  assert.match(unsure.seen[0].text, /What is this message\?/);
});

test('the facts are only worked out when the model is asked', async () => {
  let asked = 0;
  const r = await readMessage('make it red', false, () => { asked++; return { stage: 'pages', pagesDone: 0 }; }, { decide: { ask: async () => ({ q: { type: 'choice', choice: 'change', probabilities: { change: 0.99 } } }) } });
  assert.equal(r.kind, 'change'); assert.equal(r.by, 'decider'); assert.equal(asked, 0);
  // a stop goes on up
  const stop = new AbortController(); stop.abort();
  await assert.rejects(readMessage('hi', false, () => ({ stage: 'pages', pagesDone: 0 }), { signal: stop.signal, write: async () => { throw new DOMException('aborted', 'AbortError'); } }), /aborted/);
});

test('a route that came over the wire is kept only when it is one of ours', () => {
  assert.deepEqual(cleanRoute({ kind: 'question', reply: ' Soon. ', x: 1 }), { kind: 'question', reply: 'Soon.' });
  assert.deepEqual(cleanRoute({ kind: 'change' }), { kind: 'change' });
  assert.deepEqual(cleanRoute({ kind: 'both', reply: 3 }), { kind: 'both' });
  assert.equal(cleanRoute({ kind: 'question', reply: '' }), undefined);
  assert.equal(cleanRoute({ kind: 'delete' }), undefined);
  assert.equal(cleanRoute(null), undefined);
});

test("the Decisions API: questions go as an array (a yes/no as a predicate), its answers come back as Answers", () => {
  const qs = { kind: { type: 'choice' as const, instructions: 'What?', criteria: { a: 'the a', b: 'the b' } }, c0: { type: 'boolean' as const, instructions: 'Is it?', criteria: { true: 'yes', false: 'no' } } };
  assert.deepEqual(decisionBody('m', { x: 1 }, qs), {
    model: 'm',
    input: [{ role: 'user', content: [{ type: 'input_json', data: { x: 1 } }] }],
    questions: [
      { type: 'choice', name: 'kind', instructions: 'What?', choices: [{ value: 'a', description: 'the a' }, { value: 'b', description: 'the b' }] },
      { type: 'predicate', name: 'c0', instructions: 'Is it?\nTrue: yes\nFalse: no' },
    ],
  });
  const answers = [{ type: 'predicate', name: 'c0', probability: 0.78 }, { type: 'choice', name: 'kind', choice: 'a', probabilities: [{ value: 'a', probability: 0.88 }, { value: 'b', probability: 0.12 }] }];
  assert.deepEqual(decisionAnswers(answers, qs), { kind: { type: 'choice', choice: 'a', probabilities: { a: 0.88, b: 0.12 } }, c0: { type: 'boolean', probability: 0.78 } });
  // an option it was not offered, or a question with no answer, is no answer
  assert.equal(decisionAnswers([{ ...answers[1], choice: 'z' }, answers[0]], qs), undefined);
  assert.equal(decisionAnswers([answers[1]], qs), undefined);
});

test('the components a first-page change reaches: taken from the decision model only when it is sure of every one', async () => {
  const items = [{ name: 'fox', what: 'the host, orange with a scarf' }, { name: 'frame', what: 'the frame charts sit in' }];
  const reach = async (ps: number[] | undefined) => {
    const f = film(undefined);
    (f.d as unknown as { o: { decide: unknown } }).o.decide = { ask: async () => (ps ? Object.fromEntries(ps.map((p, i) => [`c${i}`, { type: 'boolean', probability: p }])) : undefined) };
    return (f.d as unknown as { kitReached(i: unknown, c: string): Promise<string[] | undefined> }).kitReached(items, 'the scarf in blue');
  };
  assert.deepEqual(await reach([0.95, 0.03]), ['fox']);
  assert.deepEqual(await reach([0.04, 0.1]), []);
  assert.equal(await reach([0.95, 0.5]), undefined);   // unsure of one: the model's session decides
  assert.equal(await reach(undefined), undefined);     // no answer: likewise
});
