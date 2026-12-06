// A narration the user recorded themselves, with its subtitles (SRT or WebVTT): the film is timed by the recording
// instead of a voice service. The script's lines must say the subtitles' words, in their order (punctuation, spaces
// and case aside); each character is placed at its share of its subtitle's span, and narrate() cuts the recording into
// cues inside its silences as it does a synthesized take. Text only here: nothing in this file decodes audio.
import type { WordTime } from './tts.js';

export interface SubtitleLine { start: number; end: number; text: string }
/** the user's recording and its subtitles, as files of the project (relative to it) */
export interface Recording { audio: string; subtitles: string }

/** a recording the narration can be timed by: an audio file beside the subtitles */
export const RECORDING_AUDIO = /\.(mp3|m4a|wav|aac|ogg|flac)$/i;
export const SUBTITLES = /\.(srt|vtt)$/i;
/** the speaker a recorded film's META.voice and voice.js name */
export const RECORDED_SPEAKER = 'recording';

const stamp = /(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})/;
const seconds = (m: RegExpExecArray) => +(m[1] ?? 0) * 3600 + +m[2] * 60 + +m[3] + +m[4].padEnd(3, '0') / 1000;

/** the lines of an SRT or WebVTT file, in time order; tags (<i>, {\an8}) and empty lines dropped */
export function parseSubtitles(src: string): SubtitleLine[] {
  const out: SubtitleLine[] = [];
  for (const block of src.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    const rows = block.split('\n');
    const at = rows.findIndex((r) => r.includes('-->'));
    if (at < 0) continue;
    const [a, b] = rows[at].split('-->');
    const s = stamp.exec(a), e = stamp.exec(b);
    if (!s || !e) continue;
    const text = rows.slice(at + 1).join(' ').replace(/<[^>]*>|\{\\[^}]*\}/g, '').replace(/\s+/g, ' ').trim();
    const start = seconds(s), end = seconds(e);
    if (text && end > start) out.push({ start, end, text });
  }
  return out.sort((x, y) => x.start - y.start);
}

/** what is compared: the spoken characters, no punctuation, spaces or symbols, lower case */
export const spokenChars = (s: string) => Array.from(s.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase());

/** every spoken character of the subtitles, with the span it is given (its share of its line's) */
export function charTimes(lines: SubtitleLine[]): { ch: string; s: number; e: number }[] {
  return lines.flatMap((l) => {
    const cs = spokenChars(l.text), step = (l.end - l.start) / Math.max(1, cs.length);
    return cs.map((ch, i) => ({ ch, s: l.start + i * step, e: l.start + (i + 1) * step }));
  });
}

/**
 * Where the script's lines leave the subtitles, if they do: undefined when every page's lines, read in order, say
 * exactly the subtitles' words. `pages` are the script's pages with their lines' text.
 */
export function recordingMismatch(pages: { id: string; lines: string[] }[], lines: SubtitleLine[]): string | undefined {
  const want = lines.flatMap((l) => spokenChars(l.text));
  let pos = 0, prev = '';
  for (const p of pages) for (const [i, line] of p.lines.entries()) {
    const got = spokenChars(line), here = `${p.id} line ${i + 1} 「${line}」`;
    for (let k = 0; k < got.length; k++, pos++) {
      if (want[pos] === got[k]) continue;
      const near = want.slice(Math.max(0, pos - 8), pos + 16).join('');
      if (pos >= want.length) return `${here} goes past the end of the recording: the subtitles end before it`;
      // at a line's first word the line before may as well be the one that ended early: both are named
      const where = k === 0 && prev ? `between ${prev} and ${here}` : here;
      return `${where}: the script says 「${got.slice(k, k + 8).join('')}」 where the recording says 「…${near}…」`;
    }
    if (got.length) prev = here;
  }
  if (pos < want.length) return `the script ends before the recording does: its last ${want.length - pos} characters are not in any line, starting 「${want.slice(pos, pos + 24).join('')}」`;
  return undefined;
}

/**
 * The span of the recording a page is cut from, and its characters' times within that span (one WordTime per spoken
 * character, as a voice service gives them for Chinese). `from`/`to`: the page's spoken characters in the whole
 * script. The span reaches halfway into the silence on either side, at most `pad` seconds.
 */
export function pageTake(times: { ch: string; s: number; e: number }[], from: number, to: number, pad = 0.4): { start: number; end: number; words: WordTime[] } {
  const first = times[from], last = times[to - 1];
  if (!first || !last) throw new Error('the page has no spoken words in the recording');
  const before = times[from - 1]?.e, after = times[to]?.s;
  const start = Math.max(0, first.s - pad, before !== undefined ? (before + first.s) / 2 : 0);
  const end = Math.min(last.e + pad, after !== undefined ? Math.max(last.e, (last.e + after) / 2) : Infinity);
  const words = times.slice(from, to).map((t) => ({ word: t.ch, startTime: +(t.s - start).toFixed(3), endTime: +(t.e - start).toFixed(3) }));
  return { start, end, words };
}
