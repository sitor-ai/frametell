import { test } from 'node:test';
import assert from 'node:assert/strict';
import { elevenLabsTts, retryWaits, volcengineTts } from './tts.js';

// a provider that never answers until the request's signal gives up
function hangingFetch(answers: number) {
  let calls = 0;
  const fetch = (_url: string, init: { signal: AbortSignal }) => {
    calls++;
    if (calls > answers) return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
    const body = { audio_base64: Buffer.from('mp3').toString('base64'), alignment: { characters: ['a'], character_start_times_seconds: [0], character_end_times_seconds: [0.1] } };
    return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  };
  return { fetch, calls: () => calls };
}

function withFakes(fetch: unknown, run: () => Promise<void>) {
  const realFetch = globalThis.fetch, realTimeout = AbortSignal.timeout;
  globalThis.fetch = fetch as typeof globalThis.fetch;
  // the 90 s deadline, shortened (and holding the event loop open, as AbortSignal.timeout's own timer doesn't)
  AbortSignal.timeout = () => { const c = new AbortController(); setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), 50); return c.signal; };
  return run().finally(() => { globalThis.fetch = realFetch; AbortSignal.timeout = realTimeout; });
}

test('a take that never answers times out and is asked again, even with a stop signal', async () => {
  const f = hangingFetch(0);
  let n = 0;
  const flaky = (url: string, init: { signal: AbortSignal }) => (n++ === 0 ? f.fetch(url, init) : hangingFetch(1).fetch(url, init));
  await withFakes(flaky, async () => {
    const out = await elevenLabsTts('k').synth('hello', { voice: 'v', signal: new AbortController().signal });
    assert.equal(out.words.length, 1);
    assert.equal(n, 2);
  });
});

test('stopping a film ends a waiting take at once, without asking again', async () => {
  const f = hangingFetch(0);
  await withFakes(f.fetch, async () => {
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 10);
    await assert.rejects(elevenLabsTts('k').synth('hello', { voice: 'v', signal: stop.signal }), { name: 'AbortError' });
    assert.equal(f.calls(), 1);
  });
});

/** a fetch that answers like the service and keeps what it was asked */
function recording(body: (url: string) => string) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch = (url: string, init: { headers: Record<string, string> }) => {
    calls.push({ url, headers: init.headers });
    return Promise.resolve(new Response(body(url), { status: 200 }));
  };
  return { fetch, calls };
}

test('both voices go to the address they are given, with the path the service expects', async () => {
  const eleven = JSON.stringify({ audio_base64: Buffer.from('mp3').toString('base64'), alignment: { characters: ['a'], character_start_times_seconds: [0], character_end_times_seconds: [0.1] } });
  const volc = [JSON.stringify({ data: Buffer.from('mp3').toString('base64') }), JSON.stringify({ sentence: { words: [{ word: 'a', startTime: 0, endTime: 0.1 }] } }), JSON.stringify({ code: 20000000 })].join('\n');
  const r = recording((url) => (url.includes('elevenlabs') ? eleven : url.includes('text-to-speech') ? SEED3 : volc));
  await withFakes(r.fetch, async () => {
    await elevenLabsTts('k', undefined, { baseUrl: 'http://gw.test/tts/elevenlabs/' }).synth('hello', { voice: 'v1', signal: new AbortController().signal });
    await volcengineTts('k', { baseUrl: 'http://gw.test/tts/volcengine' }).synth('你好', { voice: 'zh_male_yuanboxiaoshu_uranus_bigtts', signal: new AbortController().signal });
    await volcengineTts('k', { baseUrl: 'http://gw.test/tts/volcengine' }).synth('你好', { voice: 'zh_female_shuangkuaisisi_moon_bigtts', signal: new AbortController().signal });
  });
  assert.equal(r.calls[0].url, 'http://gw.test/tts/elevenlabs/v1/text-to-speech/v1/with-timestamps?output_format=mp3_44100_128');
  assert.equal(r.calls[1].url, 'http://gw.test/tts/volcengine/api/v3/text-to-speech/multi_male_yuanboxiaoshu_v3_uranus_bigtts/streaming');
  assert.equal(r.calls[2].url, 'http://gw.test/tts/volcengine/api/v3/tts/unidirectional');   // a TTS 1.0 voice has no 3.0 twin
});

/** a Seed TTS 3.0 answer: audio, then word timings, then the close */
const SEED3 = [
  { event: 'ready' }, { event: 'audio', audio: Buffer.from('mp3').toString('base64') },
  { event: 'alignment', text: '你好', words: [{ word: '你', startTime: 0, endTime: 0.2, confidence: 0.9 }, { word: '好', startTime: 0.2, endTime: 0.4 }] },
  { event: 'final', is_final: true, reason: 'TTS_STREAM_FINAL_REASON_CLOSED' },
].map((e) => JSON.stringify(e)).join('\n');
const VOLC2 = [JSON.stringify({ data: Buffer.from('mp2').toString('base64') }), JSON.stringify({ sentence: { words: [{ word: '你', startTime: 0, endTime: 0.3 }] } }), JSON.stringify({ code: 20000000 })].join('\n');

/** a fetch where 3.0 answers with `status` and `body3`, and 2.0 as it always has */
function twoServices(status: number, body3: string) {
  const urls: string[] = [];
  const fetch = (url: string) => {
    urls.push(url);
    return Promise.resolve(url.includes('text-to-speech') ? new Response(body3, { status }) : new Response(VOLC2, { status: 200 }));
  };
  return { fetch, urls };
}

test('a TTS 2.0 voice speaks on its Seed TTS 3.0 twin, with the timings 3.0 gives', async () => {
  const f = twoServices(200, SEED3);
  let out;
  await withFakes(f.fetch, async () => { out = await volcengineTts('key-a').synth('你好', { voice: 'zh_female_vv_uranus_bigtts', rate: 5 }); });
  assert.deepEqual(f.urls, ['https://voice.cn-beijing.volces.com/api/v3/text-to-speech/multi_female_vv_v3_uranus_bigtts/streaming']);
  assert.equal(out!.audio.toString(), 'mp3');
  assert.deepEqual(out!.words, [{ word: '你', startTime: 0, endTime: 0.2 }, { word: '好', startTime: 0.2, endTime: 0.4 }]);
});

test('a voice 3.0 refuses speaks on TTS 2.0 at once, and is not offered to 3.0 again', async () => {
  const f = twoServices(403, JSON.stringify({ event: 'error', error: { code: 'forbidden', message: 'requested resource not granted' } }));
  await withFakes(f.fetch, async () => {
    assert.equal((await volcengineTts('key-b').synth('你好', { voice: 'zh_female_cancan_uranus_bigtts' })).audio.toString(), 'mp2');
    assert.equal((await volcengineTts('key-b').synth('你好', { voice: 'zh_female_cancan_uranus_bigtts' })).audio.toString(), 'mp2');
  });
  assert.equal(f.urls.filter((u) => u.includes('text-to-speech')).length, 1);
  assert.equal(f.urls.filter((u) => u.includes('unidirectional')).length, 2);
});

test('3.0 failing for a moment (a 5xx, an answer cut off) falls back to 2.0 for that take only', async () => {
  const f = twoServices(200, JSON.stringify({ event: 'audio', audio: 'bXAz' }));
  await withFakes(f.fetch, async () => {
    await volcengineTts('key-c').synth('你好', { voice: 'zh_male_m191_uranus_bigtts' });
    await volcengineTts('key-c').synth('你好', { voice: 'zh_male_m191_uranus_bigtts' });
  });
  assert.equal(f.urls.filter((u) => u.includes('text-to-speech')).length, 2);
});

test('an AppID:Access Token key, which 3.0 does not take, goes straight to TTS 2.0', async () => {
  const f = twoServices(200, SEED3);
  await withFakes(f.fetch, () => volcengineTts('123:token').synth('你好', { voice: 'zh_female_vv_uranus_bigtts' }).then(() => {}));
  assert.deepEqual(f.urls, ['https://openspeech.bytedance.com/api/v3/tts/unidirectional']);
});

test('without an address the voices go to the services themselves, as before', async () => {
  const r = recording(() => JSON.stringify({ audio_base64: Buffer.from('mp3').toString('base64'), alignment: { characters: ['a'], character_start_times_seconds: [0], character_end_times_seconds: [0.1] } }));
  await withFakes(r.fetch, () => elevenLabsTts('k').synth('hello', { voice: 'v1', signal: new AbortController().signal }).then(() => {}));
  assert.ok(r.calls[0].url.startsWith('https://api.elevenlabs.io/v1/text-to-speech/v1/'));
});

test("ElevenLabs is told the film's language, and reads it from the text when the code is not taken", async () => {
  const ok = JSON.stringify({ audio_base64: Buffer.from('mp3').toString('base64'), alignment: { characters: ['a'], character_start_times_seconds: [0], character_end_times_seconds: [0.1] } });
  const bodies: Record<string, unknown>[] = [];
  let refuse = false;
  const fetch = (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body); bodies.push(b);
    return Promise.resolve(refuse && b.language_code ? new Response('{"detail":"unsupported language"}', { status: 400 }) : new Response(ok, { status: 200 }));
  };
  await withFakes(fetch as never, async () => {
    await elevenLabsTts('k').synth('¿Qué tal?', { voice: 'v1', lang: 'es', signal: new AbortController().signal });
    refuse = true;
    await elevenLabsTts('k').synth('Salut', { voice: 'v1', lang: 'xx', signal: new AbortController().signal });
  });
  assert.equal(bodies[0].language_code, 'es');
  assert.equal(bodies[1].language_code, 'xx');
  assert.equal(bodies[2].language_code, undefined);
  assert.equal(bodies.length, 3);
});

/** a Volcengine answer with audio and its words */
const VOLC_OK = [JSON.stringify({ data: Buffer.from('mp3').toString('base64') }), JSON.stringify({ sentence: { words: [{ word: '你', startTime: 0, endTime: 0.1 }] } }), JSON.stringify({ code: 20000000 })].join('\n');
const BAD_GATEWAY = '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n</body>\r\n</html>\r\n';

/** the waits between tries, shortened for the test */
async function quickWaits(run: () => Promise<void>) {
  const saved = { ...retryWaits };
  retryWaits.quick = [1, 1, 1];
  retryWaits.busy = [1, 1, 1, 1, 1, 1];
  try { await run(); } finally { Object.assign(retryWaits, saved); }
}

test('a 502 burst longer than the quick retries is waited out, and the take still comes back', async () => {
  let n = 0;
  const fetch = () => Promise.resolve(++n <= 5 ? new Response(BAD_GATEWAY, { status: 502, headers: { 'content-type': 'text/html' } }) : new Response(VOLC_OK, { status: 200 }));
  await quickWaits(() => withFakes(fetch, async () => {
    const out = await volcengineTts('k').synth('你', { voice: 'zh_female_vv_uranus_bigtts', signal: new AbortController().signal });
    assert.equal(out.words.length, 1);
  }));
  assert.equal(n, 6);
});

test('a 502 that never ends fails with the page named by its title, not "</html>"', async () => {
  let n = 0;
  const fetch = () => { n++; return Promise.resolve(new Response(BAD_GATEWAY, { status: 502 })); };
  await quickWaits(() => withFakes(fetch, async () => {
    await assert.rejects(volcengineTts('k').synth('你', { voice: 'zh_male_m191_uranus_bigtts', signal: new AbortController().signal }), { message: 'Volcengine TTS 502 (502 Bad Gateway)' });
  }));
  assert.equal(n, 1 + 1 + retryWaits.busy.length);   // Seed TTS 3.0 once, then TTS 2.0 waited out
});

test('a refusal that is not the service being down is asked again only the quick few times', async () => {
  let n = 0;
  const fetch = () => { n++; return Promise.resolve(new Response('{"detail":"invalid key"}', { status: 401 })); };
  await quickWaits(() => withFakes(fetch, async () => {
    await assert.rejects(elevenLabsTts('k').synth('hi', { voice: 'v', signal: new AbortController().signal }), /ElevenLabs 401/);
  }));
  assert.equal(n, 1 + retryWaits.quick.length);
});

test('stopping a film while it waits out a busy service ends the wait at once', async () => {
  let n = 0;
  const fetch = () => { n++; return Promise.resolve(new Response(BAD_GATEWAY, { status: 503 })); };
  const stop = new AbortController();
  const started = Date.now();
  setTimeout(() => stop.abort(), 20);
  await withFakes(fetch, async () => {
    await assert.rejects(elevenLabsTts('k').synth('hi', { voice: 'v', signal: stop.signal }), { name: 'AbortError' });
  });
  assert.equal(n, 1);
  assert.ok(Date.now() - started < 1000);
});
