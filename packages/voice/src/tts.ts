// Text-to-speech providers. Each returns the audio (mp3) and per-word timestamps (Chinese: one entry per character),
// which narrate() uses to cut a page-long utterance back into cues and to place words on the timeline.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export interface WordTime { word: string; startTime: number; endTime: number }
export interface SynthResult { audio: Buffer; words: WordTime[] }

export interface SynthOptions {
  voice: string;
  /** -50..100 (Volcengine speech_rate); ElevenLabs maps it onto speed */
  rate?: number;
  /** a tone instruction in the voice's language, e.g. relaxed and sincere, like sharing a find with a friend (Volcengine only) */
  instruction?: string;
  pitch?: number;
  /** the language of the text (ISO 639-1: es, fr, fa…), so a short line is not taken for another (ElevenLabs only) */
  lang?: string;
  signal?: AbortSignal;
}

export interface TtsProvider {
  readonly id: 'volcengine' | 'elevenlabs';
  synth(text: string, opts: SynthOptions): Promise<SynthResult>;
}

/** The service, or a gateway in front of it, is down for a moment: it answered 429 or 5xx (often an HTML error page). */
class Busy extends Error {}
const busy = (status: number) => status === 429 || status >= 500;
/** the request never reached the service (DNS, a reset connection): fetch throws a TypeError */
const unreachable = (e: unknown) => e instanceof TypeError;

/**
 * The waits between tries (ms). Any failure is asked again three times over ~9 s; a busy or unreachable service is
 * waited out for ~1.5 min, since a 502 burst at the provider (a film stopped at its voiceover on "Volcengine TTS 502
 * </html>", 2026-11-24) outlasts 9 s. Exported for tests.
 */
export const retryWaits = { quick: [1500, 3000, 4500], busy: [2000, 5000, 10_000, 20_000, 30_000, 30_000] };

/** waits ms, or ends at once when the film is stopped */
function pause(ms: number, stop?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stop?.aborted) return reject(stop.reason);
    const t = setTimeout(() => { stop?.removeEventListener('abort', end); resolve(); }, ms);
    const end = () => { clearTimeout(t); reject(stop!.reason); };
    stop?.addEventListener('abort', end, { once: true });
  });
}

async function retry<T>(fn: () => Promise<T>, stop?: AbortSignal): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if ((e as Error).name === 'AbortError' || e instanceof Mismatch) throw e;
      const waits = e instanceof Busy || unreachable(e) ? retryWaits.busy : retryWaits.quick;
      if (i >= waits.length) throw e;
      await pause(waits[i], stop);
    }
  }
}

/** an answer that is an HTML page (a gateway's or load balancer's error page), named by its title, not its last line */
function htmlPage(raw: string): string | undefined {
  if (!/^\s*</.test(raw)) return undefined;
  const title = /<title>([^<]*)<\/title>/i.exec(raw)?.[1]?.trim();
  return title ? `(${title})` : '(an HTML error page)';
}

/**
 * A request's signal: the caller's stop, and its own deadline. The deadline holds even when the caller passes a stop
 * signal (as narrating a film always does), so a provider that stops answering fails the take, and retry asks again,
 * instead of the request waiting forever.
 */
function deadline(stop: AbortSignal | undefined, ms = 90_000): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return stop ? AbortSignal.any([stop, timeout]) : timeout;
}

/** The voice is not one this resource serves (or not one the account has): the next resource may serve it. */
class Mismatch extends Error {}

/**
 * The resources a Volcengine voice may belong to, the likeliest first: TTS 2.0 presets (…_uranus_bigtts), TTS 1.0
 * presets (…_moon_bigtts, …_mars_bigtts and the rest of the 1.0 library), cloned voices (S_…). A voice sent to the
 * wrong one fails with a mismatch, which is also all an unknown id gets.
 */
export function volcengineResources(voice: string): string[] {
  if (voice.startsWith('S_')) return ['seed-icl-2.0', 'seed-icl-1.0'];
  if (/_uranus_/.test(voice)) return ['seed-tts-2.0', 'seed-tts-1.0'];
  if (/_(moon|mars|saturn)_|_bigtts$/.test(voice)) return ['seed-tts-1.0', 'seed-tts-2.0'];
  return ['seed-tts-2.0', 'seed-tts-1.0', 'seed-icl-2.0', 'seed-icl-1.0'];
}
/** voice → the resource that served it, so a whole film asks once */
const resolved = new Map<string, string>();

/** where a service is reached: its own address when absent, else a gateway that forwards the same paths to it */
export interface TtsEndpoint { baseUrl?: string }
const base = (endpoint: TtsEndpoint, own: string) => (endpoint.baseUrl || own).replace(/\/+$/, '');

/**
 * Seed TTS 3.0 (doubao-seed-tts-3.0, 2026-12): its own host, JSON events, an API key only, and only 3.0 voices. Every
 * TTS 2.0 preset we offer has a 3.0 twin (zh_female_x_uranus_bigtts → multi_female_x_v3_uranus_bigtts, checked against
 * the live service); cloned voices (S_…) speak on it as they are. TTS 1.0 voices have none. Voice ids stay 2.0 in
 * configs and films and are mapped only here.
 */
const SEED_TTS3 = 'https://voice.cn-beijing.volces.com';
export function seedTts3Voice(voice: string): string | undefined {
  if (voice.startsWith('S_') || /_v3_uranus_bigtts$/.test(voice)) return voice;
  const m = /^(?:zh|en|multi)_(.+)_uranus_bigtts$/.exec(voice);
  return m ? `multi_${m[1]}_v3_uranus_bigtts` : undefined;
}
/** 3.0 refused this key for this voice (not granted, no such voice, an AppID key): 2.0 serves it from then on */
const refused3 = new Set<string>();
class Refused extends Error {}

/**
 * Volcengine TTS: Seed TTS 3.0 for the voices it has (see above), else, or when 3.0 fails, v3 unidirectional HTTP for
 * preset voices of TTS 2.0 and 1.0 and cloned voices (S_…). The key is the new console's API key, or an older app's
 * credentials written "AppID:Access Token" (which 3.0 does not take: 2.0 serves it).
 */
export function volcengineTts(apiKey: string, endpoint: TtsEndpoint = {}): TtsProvider {
  const app = /^(\d+):(\S+)$/.exec(apiKey.trim());
  const auth: Record<string, string> = app ? { 'X-Api-App-Id': app[1], 'X-Api-Access-Key': app[2] } : { 'X-Api-Key': apiKey };
  const once = async (text: string, o: SynthOptions, resource: string): Promise<SynthResult> => {
    const req: Record<string, unknown> = { text, speaker: o.voice, audio_params: { format: 'mp3', sample_rate: 24000, speech_rate: o.rate ?? 0, enable_subtitle: true, enable_timestamp: true } };   // timestamps: 2.0 reads the first, 1.0 the second
    if (o.pitch != null) req.additions = JSON.stringify({ post_process: { pitch: o.pitch } });   // semitones; only honoured inside additions
    if (o.instruction) req.context_texts = [o.instruction];                                        // must be top-level
    const res = await fetch(`${base(endpoint, 'https://openspeech.bytedance.com')}/api/v3/tts/unidirectional`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth, 'X-Api-Resource-Id': resource, 'X-Api-Request-Id': crypto.randomUUID() },
      body: JSON.stringify({ req_params: req }),
      signal: deadline(o.signal),
    });
    const raw = await res.text(), chunks: Buffer[] = [], words: WordTime[] = [];
    let err: string | null = htmlPage(raw) ?? null;
    if (!err) for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let f;
      try { f = JSON.parse(line); } catch { err = line.slice(0, 200); continue; }
      if (f.data) chunks.push(Buffer.from(f.data, 'base64'));
      if (f.sentence?.words) words.push(...f.sentence.words);
      if (f.code && f.code !== 20000000) err = `code=${f.code} ${f.message ?? ''}`;
      if (typeof f.error === 'string') err = f.error;   // the gateway's own refusal ({ error })
    }
    if (err && /mismatch/i.test(err)) throw new Mismatch(err);
    if (res.status !== 200 || err || !chunks.length || !words.length) throw new (busy(res.status) ? Busy : Error)(`Volcengine TTS ${res.status} ${err ?? 'returned no audio'}`);
    return { audio: Buffer.concat(chunks), words };
  };
  // one take on 3.0: a failure of any kind is spoken on 2.0 at once (its own retries are 2.0's)
  const once3 = async (text: string, o: SynthOptions, voice: string): Promise<SynthResult> => {
    const settings: Record<string, unknown> = { speed: Math.min(2, Math.max(0.5, 1 + (o.rate ?? 0) / 100)) };
    if (o.pitch != null) settings.pitch = Math.min(12, Math.max(-12, o.pitch));
    if (o.instruction) settings.instructions = [o.instruction];
    const res = await fetch(`${base(endpoint, SEED_TTS3)}/api/v3/text-to-speech/${encodeURIComponent(voice)}/streaming`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': apiKey, 'X-Request-Id': crypto.randomUUID() },
      body: JSON.stringify({ text, model_id: 'doubao-seed-tts-3.0', output_format: { format: 'mp3', sample_rate: 24000 }, voice_settings: settings, enable_subtitle: true }),
      signal: deadline(o.signal),
    });
    const raw = await res.text(), chunks: Buffer[] = [], words: WordTime[] = [];
    let err: string | null = null, closed = false;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let f;
      try { f = JSON.parse(line); } catch { err = line.slice(0, 200); continue; }
      if (f.event === 'audio' && f.audio) chunks.push(Buffer.from(f.audio, 'base64'));
      if (f.event === 'alignment' && Array.isArray(f.words)) words.push(...f.words.map((w: WordTime) => ({ word: w.word, startTime: w.startTime, endTime: w.endTime })));
      if (f.event === 'final' && f.reason === 'TTS_STREAM_FINAL_REASON_CLOSED') closed = true;
      if (f.event === 'error') err = `${f.error?.code ?? ''} ${f.error?.message ?? ''}`.trim();
      if (f.error && typeof f.error === 'string') err = f.error;   // a gateway's own refusal
    }
    const why = `Seed TTS 3.0 ${res.status} ${htmlPage(raw) ?? err ?? (closed ? 'returned no audio' : 'broke off')}`;
    // a 4xx other than "too many" is this key and voice, not a passing failure: not asked again
    if (res.status >= 400 && res.status < 500 && res.status !== 429) throw new Refused(why);
    if (!res.ok || err || !closed || !chunks.length || !words.length) throw new Error(why);
    return { audio: Buffer.concat(chunks), words };
  };
  return {
    id: 'volcengine',
    async synth(text, o) {
      const voice3 = app ? undefined : seedTts3Voice(o.voice);
      if (voice3 && !refused3.has(`${apiKey}\n${o.voice}`)) {
        try { return await once3(text, o, voice3); } catch (e) {
          if (o.signal?.aborted) throw e;
          if (e instanceof Refused) refused3.add(`${apiKey}\n${o.voice}`);
          console.warn(`[voice] ${(e as Error).message}: ${o.voice} speaks on TTS 2.0`);
        }
      }
      const known = resolved.get(o.voice);
      if (known) return retry(() => once(text, o, known), o.signal);
      let last: unknown;
      for (const r of volcengineResources(o.voice)) {
        try { const out = await retry(() => once(text, o, r), o.signal); resolved.set(o.voice, r); return out; }
        catch (e) { last = e; if (!(e instanceof Mismatch)) throw e; }
      }
      throw new VoiceNotFound(o.voice, (last as Error).message);
    },
  };
}

/** no Volcengine resource serves this voice for this key: a wrong id, or a voice the account has not enabled */
export class VoiceNotFound extends Error {
  constructor(readonly voice: string, detail: string) { super(`Volcengine voice ${voice} not found for this key (${detail})`); this.name = 'VoiceNotFound'; }
}

/** ElevenLabs text-to-speech with character-level timestamps. v4 Turbo by default (2026-10-28): half the price of
 *  Multilingual v2 ($0.04 against $0.08 per 1,000 characters), second on Artificial Analysis's blind TTS arena (behind v4
 *  at full price), and it reads years and sums ("1582", "$1,000,000") as a narrator would. Turbo v2.5 is deprecated, and
 *  Flash v2.5 is a small model that misreads numbers. At most 10,000 characters a take (a page is a few hundred). A
 *  cached page keeps its audio whatever model made it, so a film narrated before keeps it until its words change */
export function elevenLabsTts(apiKey: string, model = 'eleven_v4_turbo', endpoint: TtsEndpoint = {}): TtsProvider {
  return {
    id: 'elevenlabs',
    synth: (text, o) => retry(async () => {
      const speed = Math.min(1.2, Math.max(0.7, 1 + (o.rate ?? 0) / 100));
      const ask = (lang?: string) => fetch(`${base(endpoint, 'https://api.elevenlabs.io')}/v1/text-to-speech/${encodeURIComponent(o.voice)}/with-timestamps?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'xi-api-key': apiKey },
        body: JSON.stringify({ text, model_id: model, ...(lang ? { language_code: lang } : {}), voice_settings: { stability: 0.5, similarity_boost: 0.75, speed } }),
        signal: deadline(o.signal),
      });
      let res = await ask(o.lang);
      // a language the model doesn't take by its code: it tells the language from the text itself
      if (o.lang && (res.status === 400 || res.status === 422)) res = await ask();
      if (!res.ok) { const raw = await res.text(); throw new (busy(res.status) ? Busy : Error)(`ElevenLabs ${res.status} ${htmlPage(raw) ?? raw.slice(0, 200)}`); }
      const j = (await res.json()) as { audio_base64: string; alignment?: { characters: string[]; character_start_times_seconds: number[]; character_end_times_seconds: number[] } };
      const a = j.alignment;
      if (!a) throw new Error('ElevenLabs returned no timestamps');
      const words = a.characters.map((ch, i) => ({ word: ch, startTime: a.character_start_times_seconds[i], endTime: a.character_end_times_seconds[i] }));
      return { audio: Buffer.from(j.audio_base64, 'base64'), words };
    }, o.signal),
  };
}

export interface Voice { provider: TtsProvider['id']; id: string; name: string; gender?: 'female' | 'male'; lang?: string; /** a hosted sample (ElevenLabs) */ previewUrl?: string; /** added by the user by its id (「我的音色」) */ mine?: boolean }

/**
 * Volcengine preset narrators (TTS 2.0), chosen for explainers: the four flagship voices, then narrators and
 * presenters. Earlier presets that left the list (甜美小源, 温暖阿虎, 爽快思思) still speak, and still have samples, for
 * the films that use them.
 */
export const VOLCENGINE_VOICES: Voice[] = [
  // first: a Chinese film's default narrator is the first voice made for Chinese (a bright young man's)
  { provider: 'volcengine', id: 'zh_male_yangguangqingnian_uranus_bigtts', name: '阳光青年', gender: 'male', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_male_yuanboxiaoshu_uranus_bigtts', name: '渊博小叔', gender: 'male', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_female_vv_uranus_bigtts', name: 'Vivi', gender: 'female', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_male_m191_uranus_bigtts', name: '云舟', gender: 'male', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_female_xiaohe_uranus_bigtts', name: '小何', gender: 'female', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_male_taocheng_uranus_bigtts', name: '小天', gender: 'male', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_female_cancan_uranus_bigtts', name: '知性灿灿', gender: 'female', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_male_cixingjieshuonan_uranus_bigtts', name: '磁性解说男声', gender: 'male', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_female_zhixingnv_uranus_bigtts', name: '知性女声', gender: 'female', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_male_jieshuoxiaoming_uranus_bigtts', name: '解说小明', gender: 'male', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_female_liuchangnv_uranus_bigtts', name: '流畅女声', gender: 'female', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_male_ruyayichen_uranus_bigtts', name: '儒雅逸辰', gender: 'male', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_female_qinqienv_uranus_bigtts', name: '亲切女声', gender: 'female', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_male_dongfanghaoran_uranus_bigtts', name: '东方浩然', gender: 'male', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_female_yingyujiaoxue_uranus_bigtts', name: 'Tina 老师', gender: 'female', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_male_shenyeboke_uranus_bigtts', name: '深夜播客', gender: 'male', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_female_wenroushunv_uranus_bigtts', name: '温柔淑女', gender: 'female', lang: 'zh' },
  { provider: 'volcengine', id: 'zh_male_xuanyijieshuo_uranus_bigtts', name: '悬疑解说', gender: 'male', lang: 'zh' },
];

/**
 * The preview of a built-in Volcengine voice, generated once and shipped with Studio (samples/<id>.mp3), so listening
 * to a voice never spends the user's TTS credit. ElevenLabs voices carry their own hosted previewUrl.
 */
export function bundledSample(id: string): string | undefined {
  if (!/^[\w.-]+$/.test(id)) return undefined;
  // found through the package itself, so it still resolves when the code is bundled (the desktop app)
  const f = path.join(path.dirname(createRequire(import.meta.url).resolve('@frametell/voice/package.json')), 'samples', `${id}.mp3`);
  return fs.existsSync(f) ? f : undefined;
}

/** Why the ElevenLabs voice list could not be read: the key lacks the Voices permission, the key is wrong, ElevenLabs
 * could not be reached, or something else (detail says what). */
export type ElevenLabsProblem = 'permission' | 'key' | 'network' | 'other';
export class ElevenLabsError extends Error {
  constructor(readonly problem: ElevenLabsProblem, detail: string) { super(`ElevenLabs voices: ${detail}`); this.name = 'ElevenLabsError'; }
}

/** ElevenLabs' default voices, which every account can speak with: listed when the key may speak but not read voices.
 * Their samples are spoken with the key, like any voice without a hosted preview. */
export const ELEVENLABS_DEFAULT_VOICES: Voice[] = [
  { provider: 'elevenlabs', id: 'hpp4J3VqNfWAUOO0d1Us', name: 'Bella - Professional, Bright, Warm', gender: 'female' },
  { provider: 'elevenlabs', id: 'CwhRBWXzGAHq8TQ4Fs17', name: 'Roger - Laid-Back, Casual, Resonant', gender: 'male' },
  { provider: 'elevenlabs', id: 'EXAVITQu4vr4xnSDxMaL', name: 'Sarah - Mature, Reassuring, Confident', gender: 'female' },
  { provider: 'elevenlabs', id: 'FGY2WhTYpPnrIDTdsKH5', name: 'Laura - Enthusiast, Quirky Attitude', gender: 'female' },
  { provider: 'elevenlabs', id: 'IKne3meq5aSn9XLyUdCD', name: 'Charlie - Deep, Confident, Energetic', gender: 'male' },
  { provider: 'elevenlabs', id: 'JBFqnCBsd6RMkjVDRZzb', name: 'George - Warm, Captivating Storyteller', gender: 'male' },
  { provider: 'elevenlabs', id: 'N2lVS1w4EtoT3dr4eOWO', name: 'Callum - Husky Trickster', gender: 'male' },
  { provider: 'elevenlabs', id: 'SAz9YHcvj6GT2YYXdXww', name: 'River - Relaxed, Neutral, Informative' },
  { provider: 'elevenlabs', id: 'SOYHLrjzK2X1ezoPC6cr', name: 'Harry - Fierce Warrior', gender: 'male' },
  { provider: 'elevenlabs', id: 'TX3LPaxmHKxFdv7VOQHJ', name: 'Liam - Energetic, Social Media Creator', gender: 'male' },
  { provider: 'elevenlabs', id: 'Xb7hH8MSUJpSbSDYk0k2', name: 'Alice - Clear, Engaging Educator', gender: 'female' },
  { provider: 'elevenlabs', id: 'XrExE9yKIg1WjnnlVkGX', name: 'Matilda - Knowledgable, Professional', gender: 'female' },
  { provider: 'elevenlabs', id: 'bIHbv24MWmeRgasZH58o', name: 'Will - Relaxed Optimist', gender: 'male' },
  { provider: 'elevenlabs', id: 'cgSgspJ2msm6clMCkdW9', name: 'Jessica - Playful, Bright, Warm', gender: 'female' },
  { provider: 'elevenlabs', id: 'cjVigY5qzO86Huf0OWal', name: 'Eric - Smooth, Trustworthy', gender: 'male' },
  { provider: 'elevenlabs', id: 'iP95p4xoKVk53GoZ742B', name: 'Chris - Charming, Down-to-Earth', gender: 'male' },
  { provider: 'elevenlabs', id: 'nPczCjzI2devNBz1zQrb', name: 'Brian - Deep, Resonant and Comforting', gender: 'male' },
  { provider: 'elevenlabs', id: 'onwK4e9ZLuTAKqWW03F9', name: 'Daniel - Steady Broadcaster', gender: 'male' },
  { provider: 'elevenlabs', id: 'pFZP5JQG7iQjIQuC4Bku', name: 'Lily - Velvety Actress', gender: 'female' },
  { provider: 'elevenlabs', id: 'pNInz6obpgDQGcFmaJgB', name: 'Adam - Dominant, Firm', gender: 'male' },
  { provider: 'elevenlabs', id: 'pqHfZKP75CvOlQylNhV4', name: 'Bill - Wise, Mature, Balanced', gender: 'male' },
];

/** The user's ElevenLabs voices (their library includes the premade ones). Throws an ElevenLabsError saying why not. */
export async function listElevenLabsVoices(apiKey: string): Promise<Voice[]> {
  let res: Response;
  try {
    res = await fetch('https://api.elevenlabs.io/v2/voices?page_size=100', { headers: { 'xi-api-key': apiKey }, signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    throw new ElevenLabsError('network', err.cause?.code || err.cause?.message || err.message);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let status = '', message = '';
    try { const d = JSON.parse(body).detail; status = d?.status || d?.code || ''; message = d?.message || (typeof d === 'string' ? d : ''); } catch {}
    const problem: ElevenLabsProblem = status === 'missing_permissions' || /permission/i.test(message) ? 'permission'
      : res.status === 401 || /invalid_api_key|unauthorized/.test(status) ? 'key' : 'other';
    throw new ElevenLabsError(problem, `${res.status} ${message || status || body.slice(0, 200)}`.trim());
  }
  const j = (await res.json()) as { voices: { voice_id: string; name: string; labels?: { gender?: string }; preview_url?: string }[] };
  return j.voices.map((v) => ({ provider: 'elevenlabs', id: v.voice_id, name: v.name, previewUrl: v.preview_url, gender: v.labels?.gender === 'female' ? 'female' : v.labels?.gender === 'male' ? 'male' : undefined }));
}
